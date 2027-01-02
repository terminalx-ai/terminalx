//! Authenticated JSON-lines control protocol shared by the desktop app and
//! the `terminalx` command-line client.

#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::hooks::ControlEndpoint;
use crate::recovery::RecoveryKind;
use crate::session::{PendingPermission, SessionManager, WaitView};
use crate::session_ops::{NewSession, NewTab};
use crate::sink::EventSink;
use crate::store::index::{self, SessionEntry, TabEntry, TabStatus};
use crate::store::projects::{self, Project};

#[path = "review_control.rs"]
pub(crate) mod review;
#[path = "mcp_control.rs"]
pub(crate) mod mcp_control;
#[path = "workstreams_control.rs"]
pub(crate) mod workstreams_control;

const APP_UNAVAILABLE_RECOVERY: &str =
    "Open TerminalX with the same TERMINALX_HOME, then retry status once.";
const LINEAR_INTEGRATION_RECOVERY: &str =
    "Add an API key in TerminalX Settings → Connections.";
/// Why a session started from a Jira issue has no pipeline.
const JIRA_NO_PIPELINE: &str = "A session started from a Jira issue has no Autopilot run: TerminalX reads Jira issues only.";
const JIRA_INTEGRATION_RECOVERY: &str =
    "Connect your Jira site in TerminalX Settings → Connections.";

/// The Jira credentials to read with, or why there are none.
fn jira_connection() -> Result<crate::issues::jira::JiraCredentials, ControlError> {
    crate::issues::jira::connection().map_err(|error| ControlError::new("integration_unavailable", error.to_string(), Some(JIRA_INTEGRATION_RECOVERY.into())))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    pub id: String,
    #[serde(default)]
    pub token: String,
    pub command: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<String>,
    /// The refusal's particulars for a caller that branches on them: the
    /// piece a plan rule names, the limit it broke. Most errors have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl ControlError {
    pub fn new(
        code: &str,
        message: impl Into<String>,
        recovery: impl Into<Option<String>>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recovery: recovery.into(),
            details: None,
        }
    }

    /// An orchestration refusal, with its own code and particulars.
    fn of_run(error: crate::orchestration::engine::EngineError) -> Self {
        let details = (!error.details.is_null()).then_some(error.details);
        Self { code: error.code.into(), message: error.message, recovery: error.recovery, details }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new(
            "invalid_arguments",
            message,
            Some("Run terminalx --help and correct the named argument.".into()),
        )
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(
            "not_found",
            message,
            Some("Refresh the relevant list and use a full id from its JSON output.".into()),
        )
    }

    fn ambiguous(message: impl Into<String>) -> Self {
        Self::new(
            "ambiguous_selector",
            message,
            Some("Use the full id or an exact project path.".into()),
        )
    }

    pub(crate) fn internal(error: impl std::fmt::Display) -> Self {
        Self::new(
            "internal",
            format!("{error:#}"),
            Some("Report this error and stop rather than guessing at app state.".into()),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ControlResponse {
    pub id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ControlError>,
}

impl ControlResponse {
    pub fn success(id: impl Into<String>, result: Value) -> Self {
        Self {
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: impl Into<String>, error: ControlError) -> Self {
        Self {
            id: id.into(),
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

/// Send one request to the running app. Socket and token resolution happen
/// here so every command has identical authentication and recovery behavior.
pub fn call(
    command: &str,
    mut params: Value,
    timeout: Duration,
) -> Result<ControlResponse, ControlError> {
    #[cfg(unix)]
    use std::os::unix::net::UnixStream;

    let socket = client_socket_path();
    #[cfg(unix)]
    if !socket.exists() {
        return Err(ControlError::new(
            "app_unavailable",
            format!("No running app is listening at {}.", socket.display()),
            Some(APP_UNAVAILABLE_RECOVERY.into()),
        ));
    }
    let token = std::env::var(crate::hooks::CONTROL_TOKEN_ENV)
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::fs::read_to_string(client_token_path()).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
        .ok_or_else(|| {
            ControlError::new(
                "unauthorized",
                "The control token is missing.",
                Some("Restart an app-launched tab, or let a human shell read TERMINALX_HOME/run/control.token.".into()),
            )
        })?;
    // The tab's own secret, for commands whose answer depends on which agent tab asks: the
    // session and tab a caller names are only claims.
    if matches!(command, "review.comment" | "review.answer" | "runs.takeOver" | "runs.merge" | "runs.finish" | "artifacts.publish") || command.starts_with("bots.") {
        params["hookToken"] = json!(std::env::var(crate::hooks::TOKEN_ENV).unwrap_or_default());
    }
    let request = ControlRequest {
        id: uuid::Uuid::now_v7().to_string(),
        token,
        command: command.into(),
        params,
    };
    let mut bytes = serde_json::to_vec(&request).map_err(ControlError::internal)?;
    bytes.push(b'\n');
    #[cfg(unix)]
    let line = {
    let mut stream = UnixStream::connect(&socket).map_err(|e| {
        ControlError::new(
            "app_unavailable",
            format!("Could not connect to {}: {e}", socket.display()),
            Some(APP_UNAVAILABLE_RECOVERY.into()),
        )
    })?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(ControlError::internal)?;
    // A frame larger than the socket's queue waits out a handover (PRO-589).
    stream
        .set_write_timeout(Some(crate::hooks::FRAME_WRITE))
        .map_err(ControlError::internal)?;
    stream.write_all(&bytes).map_err(ControlError::internal)?;
    stream.flush().map_err(ControlError::internal)?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).map_err(|e| {
        if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) {
            ControlError::new(
                "timeout",
                "The app did not answer before the client timeout.",
                Some("Check status before retrying a mutating command; it may already have completed.".into()),
            )
        } else {
            ControlError::internal(e)
        }
    })?;
        line
    };
    #[cfg(windows)]
    let line = crate::pipe_transport::exchange(&socket, bytes, timeout).map_err(|error| {
        let timed_out = error.kind() == std::io::ErrorKind::TimedOut;
        ControlError::new(if timed_out { "timeout" } else { "app_unavailable" },
            format!("Could not exchange a control frame at {}: {error}", socket.display()),
            Some(if timed_out { "Check status before retrying; the command may already have completed." } else { APP_UNAVAILABLE_RECOVERY }.into()))
    })?;
    let response: ControlResponse = serde_json::from_str(&line).map_err(|e| {
        ControlError::new(
            "protocol_error",
            format!("The app returned an unreadable control response: {e}"),
            Some("Update the app and CLI together, then retry status.".into()),
        )
    })?;
    if response.id != request.id {
        return Err(ControlError::new(
            "protocol_error",
            "The app response id did not match the request.",
            Some("Update the app and CLI together, then retry status.".into()),
        ));
    }
    Ok(response)
}

fn client_home() -> PathBuf {
    crate::store::state_home_env().map(std::ffi::OsString::from)
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|p| p.join(".raccoon")))
        .unwrap_or_else(|| PathBuf::from(".raccoon"))
}

fn client_socket_path() -> PathBuf {
    std::env::var_os(crate::hooks::CONTROL_SOCKET_ENV)
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            #[cfg(unix)]
            { client_home().join("run/hooks.sock") }
            #[cfg(windows)]
            { crate::pipe_transport::path_for_home(&client_home()) }
        })
}

fn client_token_path() -> PathBuf {
    client_home().join("run/control.token")
}

#[derive(Clone)]
pub struct ControlService {
    sink: Arc<dyn EventSink>,
    manager: SessionManager,
    endpoint: ControlEndpoint,
    /// Set by the headless runtime (`cloud-workspace`, `local`); the desktop
    /// app reports none.
    runtime_kind: Option<String>,
    local_lifetime: Option<Arc<crate::local_runtime::Lifetime>>,
    #[cfg(unix)]
    guest: Option<Arc<crate::local_vm::guest::Guest>>,
    #[cfg(unix)]
    local_vm_available: bool,
    /// Asks the person before edits to an existing issue. Creation never asks.
    /// Only the desktop app has a window for edits that require confirmation.
    #[cfg(feature = "desktop")]
    questions: Option<crate::issue_control::Ask>,
    /// Computer use and the built-in browser; the headless runtime has neither.
    #[cfg(feature = "desktop")]
    desktop: Option<WindowControl>,
}

#[cfg(feature = "desktop")]
#[derive(Clone)]
pub(crate) struct WindowControl {
    sink: Arc<dyn EventSink>,
    questions: Option<crate::issue_control::Ask>,
    pairing: Option<Arc<crate::pairing::PairingManager>>,
    computer: Arc<crate::computer::ComputerService>,
    browser: std::sync::Arc<crate::browser::BrowserRuntime>,
    simulator: std::sync::Arc<crate::simulator::SimulatorRuntime>,
    /// Paired machines, for `machine.*` (PRO-356).
    machines: Option<Arc<crate::machines::connect::MachineConnections>>,
}

#[cfg(feature = "desktop")]
impl WindowControl {
    pub(crate) fn new(
        sink: Arc<dyn EventSink>,
        computer: Arc<crate::computer::ComputerService>,
        browser: Arc<crate::browser::BrowserRuntime>,
        simulator: Arc<crate::simulator::SimulatorRuntime>,
    ) -> Self {
        Self { sink, computer, browser, simulator, pairing: None, questions: None, machines: None }
    }

    pub(crate) fn serve(mut self, app: tauri::AppHandle, endpoint: ControlEndpoint, pairing: Arc<crate::pairing::PairingManager>, ask: crate::issue_control::Ask) -> anyhow::Result<()> {
        use tauri::Manager;
        self.pairing = Some(pairing);
        self.questions = Some(ask);
        self.machines = app.try_state::<Arc<crate::machines::connect::MachineConnections>>().map(|state| state.inner().clone());
        crate::hooks::serve_private(endpoint, |_| crate::hooks::HookReply::refused("Agent hooks belong to the background owner."), move |request| {
            let result = (|| {
                let runtime = app.state::<crate::AppState>().runtime().ok_or_else(|| ControlError::new("desktop_unavailable","The desktop has no runtime attachment.",None::<String>))?;
                let attachment = runtime.attachment().map_err(ControlError::internal)?;
                let (command,params) = crate::local_runtime::window::receive(&request,&attachment)?;
                if matches!(command.as_str(),"window.open"|"window.quit"|"window.stopAllAndQuit") {
                    let action_app = app.clone();
                    let action_attachment = attachment.clone();
                    let action = command.clone();
                    app.run_on_main_thread(move || {
                        // Scheduling onto AppKit is another asynchronous boundary.
                        // Never apply an action from a replaced attachment.
                        let current = action_app.state::<crate::AppState>().runtime()
                            .and_then(|runtime|runtime.attachment().ok());
                        if !current.is_some_and(|current|current.epoch == action_attachment.epoch && current.lease == action_attachment.lease) { return; }
                        match action.as_str() {
                            "window.open" => crate::account::focus_main_window(&action_app),
                            "window.quit" => action_app.exit(0),
                            "window.stopAllAndQuit" => crate::quit::stop_all_and_quit(&action_app),
                            _ => unreachable!(),
                        }
                    }).map_err(ControlError::internal)?;
                    return Ok(json!({"requested":command}));
                }
                self.execute(&command,params,&request.id)
            })();
            match result {
                Ok(value) => ControlResponse::success(request.id,value),
                Err(error) => ControlResponse::failure(request.id,error),
            }
        })?;
        Ok(())
    }

    fn execute(&self, command: &str, params: Value, request_id: &str) -> Result<Value, ControlError> {
        if command == "environment.snapshot" {
            let key = params["key"].as_str().ok_or_else(|| ControlError::invalid("Environment scope required."))?;
            let revision = params["revision"].as_str().ok_or_else(|| ControlError::invalid("Environment revision required."))?;
            return crate::store::environment::desktop_snapshot(key, revision)
                .and_then(|snapshot| Ok(serde_json::to_value(snapshot)?)).map_err(|_| ControlError::internal("Environment overrides are unavailable."));
        }
        // The runtime's relay session needs a current access token (PRO-368).
        // The window rotates the session and keeps the runtime's copy itself.
        if command == "account.refresh" {
            let pairing = self.pairing.as_ref().ok_or_else(|| ControlError::internal("The account is unavailable."))?;
            pairing.refresh_account_for_runtime();
            return Ok(json!({ "refreshed": true }));
        }
        if command == "agentKey.snapshot" {
            let harness = params["harness"].as_str().ok_or_else(|| ControlError::invalid("Agent required."))?;
            let revision = params["revision"].as_str().ok_or_else(|| ControlError::invalid("Key revision required."))?;
            return crate::agent_keys::desktop_snapshot(harness, revision).map_err(|_| ControlError::internal("The agent's API key is unavailable."));
        }
        if let Some(action) = command.strip_prefix("share.") {
            let pairing = self.pairing.as_ref().ok_or_else(|| ControlError::internal("Sharing is unavailable."))?;
            let session = params["sessionId"].as_str().ok_or_else(|| ControlError::internal("Session id required."))?;
            return match action {
                "create" => {
                    let settings = serde_json::from_value(params["settings"].clone()).map_err(ControlError::internal)?;
                    tauri::async_runtime::block_on(pairing.create_share(session.into(), settings, params["directOnly"].as_bool().unwrap_or(false)))
                }
                "list" => pairing.share_status(session),
                action => pairing.change_share(session, action, params.clone()),
            }.map_err(ControlError::internal);
        }
        if let Some(method) = command.strip_prefix("computer.selfUi.") {
            return crate::self_ui::call(self.sink.as_ref(), self.questions.as_ref(), method, params);
        }
        if let Some(method) = command.strip_prefix("computer.") {
            return self.computer.call(method, params, request_id).map_err(computer_error);
        }
        if command.starts_with("browser.") { return crate::browser::control::handle(&self.browser, command, params); }
        if command.starts_with("simulator.") { return crate::simulator::control::handle(&self.simulator, command, params); }
        // Paired machines (PRO-356): resolved and checked here, run over the
        // machine's connection in the window.
        if let Some(action) = command.strip_prefix("machine.") {
            let machines = self.machines.as_ref().ok_or_else(|| ControlError::new("unsupported", "This TerminalX has no paired machines.", None::<String>))?;
            return crate::machine_control::execute(machines, self.sink.as_ref(), action, params);
        }
        // Team artifacts (PRO-158): their own switch, the session's own file, and the tab's mode.
        if command == "artifacts.publish" { return crate::team_artifact_control::publish(self.sink.as_ref(), self.questions.as_ref(), params); }
        if command == "artifacts.show" { return crate::team_artifact_control::show(self.sink.as_ref(), params); }
        if let Some(action) = command.strip_prefix("cloud.") {
            if action.starts_with("artifacts.") { return Err(ControlError::new("unsupported", "Team artifacts are published with terminalx artifact publish.", None::<String>)); }
            if action != "status" && !crate::cloud_control::enabled() { return Err(crate::cloud_control::disabled_error()); }
            let params = if action == "sessions.create" { cloud_issue_start(params)? } else { params };
            return crate::cloud_control::call(self.sink.as_ref(), action, params);
        }
        match command {
            "issues.view" | "issues.comment" | "issues.status" | "issues.assign" | "issues.label" => issue_operation(self.questions.as_ref(), command, params),
            "floating.show" | "floating.hide" | "floating.toggle" => {
                let action = command.trim_start_matches("floating.");
                self.sink.emit(crate::session_ops::FLOATING_REQUEST_EVENT, &json!({"action":action,"session":optional_string(&params,"session")}));
                Ok(json!({"requested":action}))
            }
            "perf.terminal.start" => {
                if !crate::terminal_perf::bench_enabled() {
                    return Err(ControlError::new("unsupported", "The terminal benchmark is off in this app.",
                        Some(format!("Launch a Dev build with {}=1; see docs/TERMINAL-PERFORMANCE.md.",crate::terminal_perf::BENCH_ENV))));
                }
                Ok(json!({"requestId":crate::terminal_perf::ask(self.sink.as_ref(),"bench",params)}))
            }
            "perf.terminal.poll" => {
                let id = required_string(&params,"requestId")?;
                match crate::terminal_perf::poll(&id) {
                    Ok(Some(result)) => Ok(json!({"done":true,"result":result})),
                    Ok(None) => Ok(json!({"done":false})),
                    Err(()) => Err(ControlError::not_found(format!("No terminal benchmark request {id}."))),
                }
            }
            "window.terminalCounters" => {
                let id = crate::terminal_perf::ask(self.sink.as_ref(),"counters",json!({}));
                Ok(crate::terminal_perf::wait(&id,crate::terminal_perf::COUNTERS_TIMEOUT).unwrap_or(Value::Null))
            }
            _ => Err(ControlError::invalid("This command is not a window service.")),
        }
    }
}

impl ControlService {
    /// The control service of `terminalx-serve`: sessions, tabs, permissions,
    /// worktrees and issues, without the desktop's computer use and browser.
    pub fn headless(
        sink: Arc<dyn EventSink>,
        manager: SessionManager,
        endpoint: ControlEndpoint,
        runtime_kind: String,
    ) -> Self {
        Self {
            sink,
            manager,
            endpoint,
            runtime_kind: Some(runtime_kind),
            local_lifetime: None,
            #[cfg(unix)]
            guest: None,
            #[cfg(unix)]
            local_vm_available: false,
            #[cfg(feature = "desktop")]
            questions: None,
            #[cfg(feature = "desktop")]
            desktop: None,
        }
    }

    pub fn handle(&self, mut request: ControlRequest) -> ControlResponse {
        let _github_request = crate::github_process::scope();
        let id = request.id.clone();
        if request.params.as_object_mut().is_some_and(|params| params.remove(FULL_CONTROL).is_some()) {
            if let Err(error) = self.refuse_full_control_in_a_tab() {
                return ControlResponse::failure(id, error);
            }
        }
        let _request = match self.local_lifetime.as_ref().map(|lifetime| lifetime.enter_command(request.command == "runtime.stopAll")).transpose() {
            Ok(guard) => guard,
            Err(error) => return ControlResponse::failure(id, error),
        };
        match self.execute(&request.command, request.params, &id) {
            Ok(result) => ControlResponse::success(id, result),
            Err(error) => ControlResponse::failure(id, error),
        }
    }

    #[cfg(unix)]
    pub fn with_guest(mut self, guest: Option<Arc<crate::local_vm::guest::Guest>>) -> Self {
        self.guest = guest;
        self
    }

    #[cfg(unix)]
    pub(crate) fn with_vm_controller(mut self) -> Self { self.local_vm_available=true; self }

    /// The Local VM protocols this owner serves, or `None` without a controller.
    fn local_vm_capability(&self) -> Option<Value> {
        #[cfg(unix)]
        if self.local_vm_available {
            return Some(json!({
                "protocol": crate::local_vm::journal::PROTOCOL,
                "reconciliationProtocol": crate::local_vm::provisioning::PROTOCOL,
                "onboardingProtocol": crate::local_vm::setup::PROTOCOL,
            }));
        }
        None
    }

    /// A server with full control works for an app outside TerminalX. One
    /// started in a tab refuses to run as far as it can tell, but an agent
    /// may give it nothing that says so, and Codex may start one before a tab
    /// has taken that Codex. So whose process asks is settled here, for every
    /// request, by what the system keeps of it.
    ///
    /// This holds back this program's own server, which marks its requests.
    /// It is no wall around an agent that means harm: that one runs as the
    /// person, and what it may do is the business of its session's limits.
    fn refuse_full_control_in_a_tab(&self) -> Result<(), ControlError> {
        let inside = crate::hooks::caller_capability().is_some() || match crate::hooks::caller() {
            crate::hooks::Peer::InProcess => false,
            crate::hooks::Peer::Unreadable => true,
            crate::hooks::Peer::Pid(pid) => runs_below_this_app(pid) || !process_runs(pid),
        };
        if !inside {
            return Ok(());
        }
        Err(ControlError::new(
            "forbidden",
            "This server controls all of TerminalX for an app outside it, and it was started from a TerminalX tab, so it does nothing here. In a tab, use the tab's own TerminalX tools or the terminalx command. An app opened from TerminalX counts too: open it from the Dock, the Start menu or your own terminal.",
            None::<String>,
        ))
    }

    /// A request as the control socket hands it on, for tests outside this module.
    #[cfg(test)]
    pub(crate) fn execute_for_tests(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        self.execute(command, params, "test")
    }

    pub(crate) fn with_local_lifetime(mut self, lifetime: Arc<crate::local_runtime::Lifetime>) -> Self {
        self.local_lifetime = Some(lifetime);
        self
    }

    fn execute(&self, command: &str, params: Value, request_id: &str) -> Result<Value, ControlError> {
        // PRO-158: who publishes is settled here, never taken from what the command says.
        let params = if command == "artifacts.publish" {
            self.with_proved_caller(params)
        } else if matches!(
            command,
            "mcp.manage_swarm" | "mcp.post_message" | "mcp.read_board" | "mcp.swarm_wait"
        ) {
            self.with_verified_swarm_caller(params)
        } else {
            params
        };
        #[cfg(unix)]
        if let Some(guest) = &self.guest {
            if command != "local_vm.guest" {
                return Err(ControlError::new("unsupported", "This guest serves only bounded local_vm.guest task requests.", None::<String>));
            }
            let request = serde_json::from_value(params).map_err(|error| ControlError::invalid(format!("Invalid guest request: {error}")))?;
            return guest.dispatch(request).map_err(ControlError::internal);
        }
        if command == "local_vm.guest" {
            return Err(ControlError::new("unsupported", "No pinned guest is installed; no operation was routed.", None::<String>));
        }
        // S-01, S-08, S-16: Resolve caller identity unconditionally from the
        // authenticated scoped tab capability token and OS peer-PID ancestry
        // BEFORE dispatching `local_vm.request`, `window::supported`, `runtime.*`,
        // or any command handler, enforcing default-deny least privilege.
        let window_proc = self.local_lifetime.as_ref().and_then(|lifetime| self.window_process(lifetime));
        let caller = Caller::of(&self.manager, &params);
        caller.gate_with_window(command, &params, window_proc)?;
        let agent = caller_agent_session(&caller);
        let sender = Sender::of(agent.as_deref());
        let prompt_sent = if command == "send" {
            refuse_prompting_itself(&caller, &params)?;
            refuse_prompting_loops(agent.as_deref(), &params)?
        } else {
            None
        };
        #[cfg(unix)]
        if command == "local_vm.request" {
            if !self.local_vm_available { return Err(ControlError::new("unsupported","This owner has no Local VM controller; no operation was sent.",None::<String>)); }
            let lifetime = self.local_lifetime.as_ref().ok_or_else(|| ControlError::new("unsupported", "Local VM requests require the persistent local owner.", None::<String>))?;
            let method = params["method"].as_str().ok_or_else(|| ControlError::invalid("method is required"))?;
            if method.starts_with("computer.") {
                let _admission = crate::local_vm::supervisor::admit(lifetime).map_err(ControlError::internal)?;
                return crate::computer_targets::request(&self.manager, method, params["params"].clone()).map_err(ControlError::internal);
            }
            if matches!(method, "environment.reconcileProvision" | "environment.delete" | "environment.create" | "environment.setup" | "environment.setupAction") {
                let _admission = crate::local_vm::supervisor::admit_exclusive(lifetime).map_err(ControlError::internal)?;
                return crate::local_vm::host::request(method, params["params"].clone()).map_err(ControlError::internal);
            }
            let _admission = crate::local_vm::supervisor::admit(lifetime).map_err(ControlError::internal)?;
            return crate::local_vm::host::request(method, params["params"].clone()).map_err(ControlError::internal);
        }
        // Only the runtime a command first reaches knows its caller: what passes it on to a cloud session or
        // another computer carries this, and never takes it away.
        let mut params = params;
        if matches!(command, "cloud.send" | "machine.send") && sender.agent().is_some() && params.is_object() {
            params[crate::cloud_agents::mailbox::FROM_AGENT] = json!(true);
        }
        // A run's worker stays within its limits on other machines too (S-08: resolved caller).
        if let Some(action) = command.strip_prefix("machine.") {
            refuse_limited_machine_caller(&caller, action, &params)?;
        }
        // Work in a cloud workspace is held to the bot's access here, before the window hears of it (PRO-514).
        if let Some(action) = command.strip_prefix("cloud.") {
            if matches!(command, "cloud.sessions.create" | "cloud.send" | "cloud.resume") {
                return caller.cloud(action, params, |params| self.execute_gated_by(command, params, request_id, sender));
            }
        }
        let result = self.execute_gated_by(command, params, request_id, sender);
        // Only a prompt that was sent counts toward the loop limits.
        if let (Ok(_), Some((from, to))) = (&result, prompt_sent) {
            PROMPT_LOOPS.lock().unwrap_or_else(|e| e.into_inner()).record(&from, &to, Instant::now());
        }
        result
    }

    /// [`Self::execute`] once who sent the command has been settled, for a
    /// caller known only by its tab token, if it has one.
    fn execute_gated(&self, command: &str, params: Value, request_id: &str) -> Result<Value, ControlError> {
        let agent = crate::hooks::caller_capability().map(|cap| cap.session_id);
        self.execute_gated_by(command, params, request_id, Sender::of(agent.as_deref()))
    }

    /// [`Self::execute`] once who sent the command has been settled
    /// ([`Sender`]): a person, or the agent of a session.
    fn execute_gated_by(&self, command: &str, params: Value, request_id: &str, sender: Sender<'_>) -> Result<Value, ControlError> {
        // Local-first Artifacts (PRO-245): `terminalx artifact publish <file> [--title]`
        // without team-specific flags (--org/--template/--new-version/--note) publishes
        // directly into `$TERMINALX_HOME/artifacts/<session>/` on any owner.
        if command == "artifacts.publish" && !crate::artifacts::is_team_publish(&params) {
            return crate::artifacts::publish_control(&self.manager, self.sink.as_ref(), params);
        }
        if command == "artifacts.list" {
            return crate::artifacts::list_control(params);
        }
        if let Some(lifetime) = &self.local_lifetime {
            if command == crate::serve_cli::consent::WINDOW_REGISTER {
                // S-37: Unconditionally block scoped agent tabs, unreadable peers,
                // runtime descendants, and processes inside TerminalX panes from
                // registering as the window service — regardless of whether Bots is on.
                if crate::hooks::caller_capability().is_some() {
                    return Err(ControlError::new(
                        "forbidden",
                        "An agent tab cannot register as the TerminalX window.",
                        Some("Only the TerminalX desktop window may register window services.".into()),
                    ));
                }
                #[cfg(unix)]
                match crate::hooks::caller() {
                    crate::hooks::Peer::Unreadable => return Err(gone()),
                    crate::hooks::Peer::Pid(pid) if matches!(self.manager.session_of_process(pid), Ok(Some(_))) => {
                        return Err(ControlError::new(
                            "forbidden",
                            "A process inside a TerminalX pane cannot register as the window.",
                            Some("Only the TerminalX desktop window may register window services.".into()),
                        ));
                    }
                    crate::hooks::Peer::Pid(_) | crate::hooks::Peer::InProcess => {}
                }
                // A runtime whose window's key is pinned takes for the window
                // only a registrant that proves it is, unconditionally whether
                // Bots is on or off (PRO-489, S-37): an unproven caller never
                // registers as the window service and cannot intercept window RPCs.
                let mut params = params;
                let window = current_window();
                let proof = window.keyed().then(|| self.prove_window(&mut params, &window));
                if let Some(object) = params.as_object_mut() { object.remove(crate::serve_cli::consent::PARAM); }
                let unproven = match &proof { Some(Err(error)) => Some(error.message.clone()), _ => None };
                if let Some(message) = &unproven {
                    // One that is no registration of this runtime's (no
                    // current lease, no private endpoint) is refused as it
                    // is with a proof, before it changes anything (PRO-508).
                    lifetime.window.validate(lifetime, &params)?;
                    log::warn!("a registration as the window did not prove it is the window ({message}): refused");
                    // The process that now cannot prove it is no longer taken
                    // for the window (PRO-507). Another process's registration
                    // unseats no one, a handover's window included (PRO-508).
                    #[cfg(unix)]
                    lifetime.window.unproven_from(crate::hooks::caller_pid());
                    // Unconditionally refuse unproven window service registration
                    // even when Bots is off so agent/untrusted callers cannot hijack
                    // window-forwarded RPCs while the desktop window is restarting (S-37).
                    lifetime.window.refused_unproven(lifetime, &params);
                    return Ok(json!({"registered": false, "proven": false, "message": message}));
                }
                // S-37: Even on an unkeyed runtime (or after proof), never allow
                // a runtime child/descendant or pane process to register as the window.
                #[cfg(unix)]
                if matches!(crate::hooks::caller(), crate::hooks::Peer::Pid(pid) if !self.may_be_the_window(pid)) {
                    return Err(ControlError::new(
                        "forbidden",
                        "A process inside a TerminalX pane or under this runtime cannot register as the window.",
                        Some("Only the TerminalX desktop window may register window services.".into()),
                    ));
                }
                let mut registered = lifetime.window.register(lifetime, params)?;
                // A desktop launch that could not pin the window's key (Keychain
                // could not be read then): bots are held by placement alone here,
                // which the window says (PRO-489 review, low).
                if crate::bots::containment_active() && window.unpinned() {
                    registered["pinned"] = json!(false);
                    registered["message"] = json!(UNPINNED);
                }
                // The registrant is the window from now on: the process that
                // proved it, when it is the one that asked; where no key is
                // pinned, one that runs in no pane and not under this runtime
                // (PRO-468). Only the Unix bot guard reads it (`refuse_bot_runtime_call`).
                #[cfg(unix)]
                if let Some(pid) = crate::hooks::caller_pid() {
                    let proven = matches!(proof, Some(Ok(witness)) if witness == pid);
                    let window = match proof { Some(Ok(witness)) => witness == pid, Some(Err(_)) => false, None => self.may_be_the_window(pid) };
                    match crate::serve_cli::consent::started_at(pid) {
                        Some(started) if window => lifetime.window.recognise((pid, started), proven),
                        _ => log::warn!("process {pid} registered as the window, but did not prove it, or runs in a pane or under this runtime: not taken for the window"),
                    }
                }
                return Ok(registered);
            }
            if crate::local_runtime::window::supported(command) { return lifetime.window.call(command, params); }
        }
        if command.starts_with("runtime.") {
            if let Some(lifetime) = &self.local_lifetime {
                if command == "runtime.dataPrivacy.refresh" {
                    return serde_json::to_value(crate::data_privacy::owner_status(lifetime.epoch())).map_err(ControlError::internal);
                }
                // Operating computers (PRO-341, `machine_wire`).
                if command.starts_with("runtime.machineHost.") {
                    // Only a person makes a pairing code or lets a computer
                    // in: never an agent or terminal this runtime started
                    // (docs/MACHINES.md, "Who may answer"; `consent`).
                    let params = {
                        let mut params = params;
                        if crate::serve_cli::consent::guards(command) {
                            #[cfg(unix)]
                            let run = self.endpoint.socket.parent().ok_or_else(|| ControlError::internal("the control socket has no directory"))?.to_owned();
                            // A pipe has no directory: the witness belongs to this home's `run`.
                            #[cfg(windows)]
                            let run = crate::store::root().map_err(ControlError::internal)?.join("run");
                            crate::serve_cli::consent::verify(&run, &mut params)?;
                        }
                        params
                    };
                    return match crate::machine_host::installed() {
                        Some(host) => host.execute(command, params),
                        None => Err(ControlError::new("unsupported", "This runtime does not host operating computers.", None::<String>)),
                    };
                }
                // The window's report of the app's own updater run, for a
                // computer that asked this machine to update (PRO-354). Only
                // the attached window reports.
                if command == "runtime.machineUpdate.report" {
                    let epoch = params["epoch"].as_str().unwrap_or_default();
                    let lease = params["lease"].as_str().unwrap_or_default();
                    lifetime.attachment(epoch, lease).map_err(|_| ControlError::new("unavailable", "The desktop attachment is no longer current.", None::<String>))?;
                    let data = crate::store::root().map_err(ControlError::internal)?;
                    return crate::remote::machine_update::report(&data, &params).map_err(|error| ControlError::invalid(format!("{error:#}")));
                }
                // Who a paired phone's or a share's request is from is taken
                // from its parameters: only the window relays them (PRO-489).
                if command.starts_with("runtime.mobile.") || command.starts_with("runtime.sharing.") {
                    refuse_unless_the_window(&self.manager, self.window_process(lifetime), current_window().keyed())?;
                }
                if command.starts_with("runtime.secrets.") {
                    // 1Password secret handle operations belong strictly to the operator window
                    // (a person), never to bots or agent processes.
                    refuse_unless_the_window(&self.manager, self.window_process(lifetime), current_window().keyed())?;
                    if sender != Sender::Person {
                        return Err(ControlError::new(
                            "person_required",
                            format!("Only a person may run `{command}`."),
                            Some("Approve or revoke 1Password secrets from the TerminalX window.".into()),
                        ));
                    }
                    return crate::local_runtime::calls::execute(&self.manager, &self.sink, command, params)
                        .map_err(ControlError::internal);
                }
                if let Some(method) = command.strip_prefix("runtime.mobile.") {
                    return crate::local_runtime::mobile::execute(&self.manager, lifetime, method, params).map_err(ControlError::internal);
                }
                if let Some(method) = command.strip_prefix("runtime.sharing.") {
                    return crate::local_sharing::owner::execute(&self.manager, lifetime, method, params).map_err(ControlError::internal);
                }
                if command.starts_with("runtime.session.") || command.starts_with("runtime.pty.") {
                    // A process in a bot's session reads here and changes nothing:
                    // its writes go through the commands that hold it to its bot (PRO-468).
                    // Where the window proves itself, only it writes here (PRO-489).
                    refuse_bot_runtime_call(&self.manager, command, &params, self.window_process(lifetime), current_window().keyed())?;
                    // What stops, closes, removes or deletes a session is held to who sent it.
                    refuse_runtime_sender(&self.manager, command, &params, sender)?;
                }
                if matches!(command, "runtime.session.workspace" | "runtime.session.pipeline" | "runtime.session.create" | "runtime.session.rowStatuses" | "runtime.session.workspaceSetup" | "runtime.pty.githubLogin") {
                    // Missing/expired origin stamps still permit local facts,
                    // but never acquire today's authority after socket queues
                    // or a listener handover. Authentication preceded this.
                    let ticket = serde_json::from_value::<crate::data_privacy::Forwarding>(params["networkAuthority"].clone())
                        .ok().map(|authority| authority.admit(lifetime.epoch())).unwrap_or_else(crate::data_privacy::Ticket::denied);
                    return crate::github_process::with_ticket(ticket, ||
                        crate::local_runtime::calls::execute(&self.manager, &self.sink, command, params).map_err(ControlError::internal));
                }
                if command.starts_with("runtime.session.") || command.starts_with("runtime.pty.") {
                    // Bots (PRO-468): what gives a bot more than it has comes from the window, a person, only.
                    let params = {
                        let mut params = params;
                        if crate::local_runtime::calls::SENDS.contains(&command) {
                            // Said here, over whatever the request says of itself.
                            let Some(params) = params.as_object_mut() else { return Err(ControlError::invalid("The parameters must be an object.")) };
                            params.insert(crate::local_runtime::calls::BY_PERSON.into(), json!(sender == Sender::Person));
                        }
                        if command == crate::serve_cli::consent::BOTS_COMMAND {
                            #[cfg(unix)]
                            let run = self.endpoint.socket.parent().ok_or_else(|| ControlError::internal("the control socket has no directory"))?.to_owned();
                            #[cfg(windows)]
                            let run = crate::store::root().map_err(ControlError::internal)?.join("run");
                            bots_from_a_person(&run, &mut params, &crate::serve_cli::consent::Window::current())?;
                        }
                        params
                    };
                    return crate::local_runtime::calls::execute(&self.manager, &self.sink, command, params).map_err(ControlError::internal);
                }
                // What stopping this runtime now would cut short, and a stop
                // committed only when nothing would be: what a newer desktop
                // replacing it by itself needs (#730).
                if command == "runtime.work" {
                    return Ok(json!({ "work": self.manager.retire_work() }));
                }
                if command == "runtime.stopAllIfIdle" {
                    let mut params = params;
                    self.refuse_runtime_lifecycle(lifetime, command, &mut params)?;
                    {
                        // No turn, start or send is admitted between the check and the stop.
                        let _admission = crate::issue_pipeline::admission::lock();
                        lifetime.stop_all_if(&params, || {
                            let work = self.manager.retire_work();
                            if work.is_empty() { return Ok(()); }
                            Err(ControlError::new("runtime_busy", format!("Stopping the runtime now would cut short {} piece(s) of work.", work.len()), None::<String>))
                        })?;
                        self.manager.begin_shutdown();
                    }
                    if let Err(error) = self.manager.stop_all_confirmed() {
                        lifetime.stop_failed();
                        return Err(ControlError::internal(error));
                    }
                    return Ok(json!({ "stopping": true }));
                }
                // Replacing this runtime in place, keeping everything it runs (#765).
                #[cfg(unix)]
                if command == "runtime.handover.plan" {
                    let mut params = params;
                    self.refuse_runtime_lifecycle(lifetime, command, &mut params)?;
                    return crate::local_runtime::handover::plan(lifetime, &params);
                }
                #[cfg(unix)]
                if command == "runtime.handover" {
                    let mut params = params;
                    self.refuse_runtime_lifecycle(lifetime, command, &mut params)?;
                    return crate::local_runtime::handover::begin(lifetime, params);
                }
                if command == "runtime.liveness" {
                    // What a desktop needs to find and watch this owner, and
                    // nothing that waits on a session, tab, terminal or share:
                    // a probe of a wedged owner must not become one more
                    // request held up behind it (#661).
                    let mut liveness = json!({ "pid": std::process::id(), "socket": self.endpoint.socket, "localRuntime": lifetime.status() });
                    if let Some(kind) = &self.runtime_kind { liveness["runtimeKind"] = json!(kind); }
                    // The desktop pins this owner's Local VM capability from
                    // this answer; it is fixed for the owner's life.
                    if let Some(local_vm) = self.local_vm_capability() { liveness["localVm"] = local_vm; }
                    return Ok(liveness);
                }
                if command == "runtime.stopAll" {
                    let mut params = params;
                    self.refuse_runtime_lifecycle(lifetime, command, &mut params)?;
                    return crate::local_runtime::stop_all(&self.manager, lifetime, params);
                }
                let mut params = params;
                self.refuse_runtime_lifecycle(lifetime, command, &mut params)?;
                return lifetime.command(command, params);
            }
        }
        #[cfg(all(feature = "desktop", unix))]
        if crate::local_runtime::window::supported(command) {
            if let Some(desktop) = &self.desktop { return desktop.execute(command, params, request_id); }
        }
        #[cfg(feature = "desktop")]
        if let Some(desktop) = &self.desktop {
            if let Some(action) = command.strip_prefix("share.") {
                let pairing = desktop.pairing.as_ref().ok_or_else(|| ControlError::internal("Sharing is unavailable."))?;
                let session = params["sessionId"].as_str().ok_or_else(|| ControlError::internal("Session id required."))?;
                let result = match action {
                    "create" => {
                        let settings = serde_json::from_value(params["settings"].clone()).map_err(ControlError::internal)?;
                        tauri::async_runtime::block_on(pairing.create_share(session.into(), settings, params["directOnly"].as_bool().unwrap_or(false)))
                    }
                    "list" => pairing.share_status(session),
                    action => pairing.change_share(session, action, params.clone()),
                };
                return result.map_err(ControlError::internal);
            }
            if let Some(method) = command.strip_prefix("computer.selfUi.") {
                return crate::self_ui::call(self.sink.as_ref(), self.questions.as_ref(), method, params);
            }
            if let Some(method) = command.strip_prefix("computer.") {
                // Computer-use errors keep their own codes: the skill guide
                // teaches recovery per code, so they must not collapse into
                // `internal`.
                return desktop
                    .computer
                    .call(method, params, request_id)
                    .map_err(computer_error);
            }
            if command.starts_with("browser.") {
                return crate::browser::control::handle(&desktop.browser, command, params);
            }
            if command.starts_with("simulator.") {
                return crate::simulator::control::handle(&desktop.simulator, command, params);
            }
        }
        #[cfg(not(feature = "desktop"))]
        let _ = request_id;
        // Cloud workspaces (PRO-40): the window decides and acts, exactly as a
        // click there would. The headless runtime has no account and no window.
        if let Some(action) = command.strip_prefix("cloud.") {
            if !self.has_webview() {
                return Err(ControlError::new(
                    "unsupported",
                    format!("{command} needs the TerminalX desktop app, signed in."),
                    None::<String>,
                ));
            }
            // The person's switch is checked here, in native code, before the
            // window hears of the command. `status` still answers, to say so.
            if action.starts_with("artifacts.") {
                return Err(ControlError::new("unsupported", "Team artifacts are published with terminalx artifact publish.", None::<String>));
            }
            if action != "status" && !crate::cloud_control::enabled() {
                return Err(crate::cloud_control::disabled_error());
            }
            let params = if action == "sessions.create" { cloud_issue_start(params)? } else { params };
            return crate::cloud_control::call(self.sink.as_ref(), action, params);
        }
        // Paired machines live in the desktop app; the window above serves them.
        if command.starts_with("machine.") {
            return Err(ControlError::new(
                "unsupported",
                format!("{command} needs the TerminalX desktop app: machines are paired with it."),
                Some("Run it on the computer that paired the machine, with TerminalX open.".into()),
            ));
        }
        // The Local VM (`container_vm.rs`): its runtime's CLI does the work, so any TerminalX process can.
        if let Some(action) = command.strip_prefix("vm.") {
            // Stopping the Local VM ends whatever runs in it, an agent's work included.
            if action == "stop" && matches!(sender, Sender::Agent(_)) {
                return Err(ControlError::new(
                    "person_required",
                    "Only a person may stop the Local VM: it ends whatever runs in it, and this command came from an agent.",
                    Some("Ask the person to stop it in TerminalX.".into()),
                ));
            }
            let vm_error = |error: anyhow::Error| ControlError::new("vm_failed", format!("{error:#}"), Some("See `terminalx skills get local-vm`.".to_string()));
            // `--target` names one exact computer from `vm inventory`; without
            // it, the Local VM's own container, as before targets existed.
            let selected: Option<crate::computer_targets::Target> = if matches!(action, "call" | "tools" | "screenshot") {
                Some(match params.get("target").filter(|target| !target.is_null()) {
                    Some(target) => serde_json::from_value(target.clone()).map_err(|_| ControlError::invalid("--target must be an exact computer identity from `terminalx vm inventory`; no container was selected"))?,
                    None => crate::container_vm::default_target().map_err(vm_error)?,
                })
            } else { None };
            let result = match action {
                "inventory" => crate::computer_targets::inventory().map(|inventory| json!(inventory)).map_err(vm_error),
                "status" => Ok(json!(crate::container_vm::status())),
                "start" => crate::container_vm::start().map(|status| json!(status)).map_err(vm_error),
                "stop" => crate::container_vm::stop().map(|status| json!(status)).map_err(vm_error),
                "call" => {
                    let tool = params["tool"].as_str().unwrap_or_default();
                    let arguments = params["arguments"].as_str().unwrap_or("{}");
                    crate::container_vm::call(selected.as_ref().unwrap(), tool, arguments).map(|output| json!({"output": output})).map_err(vm_error)
                }
                "tools" => crate::container_vm::tools(selected.as_ref().unwrap(), params["tool"].as_str()).map(|output| json!({"output": output})).map_err(vm_error),
                "screenshot" => crate::container_vm::screenshot(selected.as_ref().unwrap(), params["out"].as_str().map(std::path::PathBuf::from)).map(|path| json!({"path": path})).map_err(vm_error),
                other => Err(ControlError::new("invalid_arguments", format!("Unknown vm command {other}."), None::<String>)),
            };
            if matches!(action, "start" | "stop") {
                self.sink.emit(crate::container_vm::CHANGED_EVENT, &json!({}));
            }
            return result;
        }
        if command.starts_with("computer.") || command.starts_with("browser.") || command.starts_with("simulator.") {
            return Err(ControlError::new(
                "unsupported",
                format!("{command} needs the TerminalX desktop app; terminalx-serve has no browser, simulator, or computer use."),
                None::<String>,
            ));
        }
        match command {
            "status" => {
                let (projects, _) = projects::list().map_err(ControlError::internal)?;
                let mut status = json!({
                    "appVersion": env!("CARGO_PKG_VERSION"),
                    "pid": std::process::id(),
                    "socket": self.endpoint.socket,
                    // Whether a shell with no app environment reaches this
                    // launch: false while another TerminalX holds the home.
                    "publishesHome": self.endpoint.publishes(),
                    "projects": projects,
                    "runningTabs": self.manager.running_tabs(),
                    "startupIncident": crate::startup::snapshot().ok().and_then(|state| state.active().cloned()).map(|incident| json!({
                        "id": incident.id, "detectedAt": incident.detected_at, "escalatedAt": incident.escalated_at,
                        "affectedLaunches": incident.launches.len(), "blockedPipelines": incident.blocked_pipelines,
                        "probePending": incident.probe.is_some_and(|probe| probe.result.is_none()),
                        "action": "Inspect Local startup diagnostics. Pending or host-blocked validation is not a pass."
                    })),
                });
                if let Some(kind) = &self.runtime_kind {
                    status["runtimeKind"] = json!(kind);
                }
                if let Some(lifetime) = &self.local_lifetime {
                    status["localRuntime"] = lifetime.status();
                    if let Some(local_vm) = self.local_vm_capability() { status["localVm"] = local_vm; }
                }
                if let Some(grants) = crate::cloud_grants::status_json() {
                    status["agentGrants"] = grants;
                }
                if let Some(config) = crate::cloud_config::status_json() {
                    status["workspaceConfig"] = config;
                }
                status["terminals"] = self.terminal_status();
                // Server-verified, live bot session-tools authorization for the tab
                // MCP server (`mcp_server.rs`): requires a verified scoped tab token
                // whose acting bot is currently unpaused with full access.
                let caller = Caller::of(&self.manager, &params);
                if caller.cap.is_some()
                    && caller.bot.is_some()
                    && !caller.paused
                    && caller.access == crate::bots::BotAccess::Full
                {
                    status["callerBotSessionTools"] = json!(true);
                }
                Ok(status)
            }
            "perf.terminal.start" => {
                if !self.has_webview() || !crate::terminal_perf::bench_enabled() {
                    return Err(ControlError::new(
                        "unsupported",
                        "The terminal benchmark is off in this app.",
                        Some(format!("Launch a Dev build with {}=1; see docs/TERMINAL-PERFORMANCE.md.", crate::terminal_perf::BENCH_ENV)),
                    ));
                }
                let id = crate::terminal_perf::ask(self.sink.as_ref(), "bench", params);
                Ok(json!({ "requestId": id }))
            }
            "perf.terminal.poll" => {
                let id = required_string(&params, "requestId")?;
                match crate::terminal_perf::poll(&id) {
                    Ok(Some(result)) => Ok(json!({ "done": true, "result": result })),
                    Ok(None) => Ok(json!({ "done": false })),
                    Err(()) => Err(ControlError::not_found(format!("No terminal benchmark request {id}."))),
                }
            }
            "config.show" => {
                let project = optional_string(&params, "project").map(|selector| resolve_project(&selector)).transpose()?;
                let resolved = crate::store::configuration::view(project.as_ref().map(|p| p.path.as_str())).map_err(ControlError::internal)?;
                serde_json::to_value(resolved).map_err(ControlError::internal)
            }
            "setup.status" => {
                let project_path = if let Some(selector) = optional_string(&params, "project") {
                    if let Ok(project) = resolve_project(&selector) {
                        std::path::PathBuf::from(project.path)
                    } else {
                        let candidate = std::path::PathBuf::from(&selector);
                        if candidate.is_dir() {
                            candidate.canonicalize().unwrap_or(candidate)
                        } else {
                            return Err(ControlError::not_found(format!("No project or directory found for `{selector}`.")));
                        }
                    }
                } else {
                    let (list, last_selected) = projects::list().map_err(ControlError::internal)?;
                    if let Some(path) = last_selected.filter(|p| std::path::Path::new(p).is_dir()) {
                        std::path::PathBuf::from(path)
                    } else if let Some(first) = list.first() {
                        std::path::PathBuf::from(&first.path)
                    } else {
                        std::env::current_dir().map_err(ControlError::internal)?
                    }
                };
                let report = crate::repo_setup::inspect(&project_path);
                let format = optional_string(&params, "format");
                if format.as_deref().is_some_and(|f| f.eq_ignore_ascii_case("md") || f.eq_ignore_ascii_case("markdown")) {
                    let markdown = crate::repo_setup::format_markdown(&report);
                    Ok(json!({ "markdown": markdown, "report": report }))
                } else {
                    serde_json::to_value(report).map_err(ControlError::internal)
                }
            }
            "quota.pace" => crate::quota_pace_control::handle(&self.manager, params),
            "projects.list" => {
                let (projects, last_selected) = projects::list().map_err(ControlError::internal)?;
                Ok(json!({"projects": projects, "lastSelected": last_selected}))
            }
            // `terminalx-serve projects add` on a headless server (PRO-353):
            // the runtime writes the store, so no write of its own is lost,
            // and a paired computer's `machine.changed` hears of it.
            //
            // `terminalx projects add` (#1078) passes `refuseExisting`: the
            // same checks, but a folder that is already a project is refused
            // with `already_added`, so a script learns nothing was added.
            "projects.add" => {
                let path = required_string(&params, "path")?;
                let refuse_existing = params.get("refuseExisting").and_then(Value::as_bool).unwrap_or(false);
                let added = if refuse_existing { projects::add_new(&path) } else { projects::ensure(&path) };
                let project = added.map_err(project_refusal)?;
                self.sink.emit("projects_changed", &());
                Ok(json!({ "project": project }))
            }
            // `terminalx projects remove` (#1078), as the sidebar's Remove
            // project does it: the project's open conversations are archived
            // (Show archived brings them back), the project leaves the list,
            // and the folder on disk is not touched.
            "projects.remove" => {
                let selector = required_string(&params, "project")?;
                let project = resolve_project_exactly(&selector)?;
                let open: Vec<String> = index::stored().map_err(ControlError::internal)?
                    .iter()
                    .filter(|session| !session.archived && session.project() == Some(project.path.as_str()))
                    .map(|session| session.id.clone())
                    .collect();
                // An agent removing a project archives as an agent, and never its own session.
                let by = archive_actor(sender.agent(), &open, true)?;
                if !open.is_empty() {
                    crate::session_archive::set_archived(self.sink.as_ref(), &open, true, by)
                        .map_err(ControlError::internal)?;
                }
                projects::remove_for_agent(&project.path).map_err(ControlError::internal)?;
                self.sink.emit("projects_changed", &());
                Ok(json!({ "project": project, "archivedSessions": open }))
            }
            "sessions.list" => self.sessions_list(params),
            "sections.list" => crate::sections_control::list(),
            "sections.manage" => crate::sections_control::manage(
                self.sink.as_ref(),
                params,
                sender.agent(),
                crate::hooks::caller_capability().as_ref(),
            ),
            "sessions.show" => {
                let selector = required_string(&params, "session")?;
                let mut session = resolve_session(&selector)?;
                self.manager.annotate_row_statuses(std::slice::from_mut(&mut session));
                Ok(crate::session_usage::with_cost(&session))
            }
            // Tokens and estimated cost (PRO-273): read again from the
            // agents' transcripts, so a turn under way counts as far as it got.
            "sessions.usage" => self.sessions_usage(params),
            "sessions.create" => self.sessions_create(params),
            "sessions.report" => self.sessions_report(params),
            // Commands of their own, not switches on `sessions.list`: a
            // runtime that does not know them refuses, where one handed an
            // unknown switch would answer with every session there is.
            "sessions.children" => self.sessions_children(params),
            "sessions.stop" => self.sessions_stop(params, sender),
            // The floating window is the desktop app's; the request is handed
            // to it as an event, so this service needs no window of its own.
            "floating.show" | "floating.hide" | "floating.toggle" => {
                if !self.has_webview() {
                    return Err(ControlError::new("unsupported", "The floating chat window needs the TerminalX desktop app; this runtime has no window.", None));
                }
                let action = command.trim_start_matches("floating.");
                self.sink.emit(crate::session_ops::FLOATING_REQUEST_EVENT, &json!({ "action": action, "session": optional_string(&params, "session") }));
                Ok(json!({ "requested": action }))
            }
            "sessions.rename" => {
                let session = resolve_session(&required_string(&params, "session")?)?;
                let title = params.get("title").and_then(Value::as_str)
                    .ok_or_else(|| ControlError::invalid("Missing title."))?.to_string();
                let patch = crate::session_ops::SessionPatch { title: Some(title), ..Default::default() };
                let session = crate::session_ops::update_session_meta(&session.id, &patch)
                    .map_err(ControlError::internal)?;
                self.sink.emit("session_updated", &session);
                Ok(json!({"sessionId": session.id, "session": session}))
            }
            "sessions.pin" | "sessions.unpin" => {
                let session = resolve_session(&required_string(&params, "session")?)?;
                let pinned = if command == "sessions.unpin" {
                    false
                } else {
                    params.get("pinned").and_then(Value::as_bool).unwrap_or(true)
                };
                crate::sections_control::set_session_pinned(
                    self.sink.as_ref(),
                    sender.agent(),
                    crate::hooks::caller_capability().as_ref(),
                    &session.id,
                    pinned,
                )?;
                Ok(json!({"sessionId": session.id, "pinned": pinned}))
            }
            "sessions.status" => {
                let status = serde_json::from_value::<index::ManualStatus>(params.get("status").cloned().unwrap_or(Value::Null))
                    .map_err(|_| ControlError::invalid("Status must be backlog, in_progress, in_review, done or canceled."))?;
                let session = resolve_session(&required_string(&params, "session")?)?;
                let session = crate::sections_control::set_session_manual_status(
                    self.sink.as_ref(),
                    sender.agent(),
                    crate::hooks::caller_capability().as_ref(),
                    &session.id,
                    status,
                )?;
                Ok(json!({"sessionId": session.id, "session": session}))
            }
            // The app's own archive (#718): the windows hear of it at once.
            "sessions.archive" | "sessions.unarchive" => {
                let selectors: Vec<String> = match params.get("sessions") {
                    Some(Value::Array(values)) => values.iter().map(|value| value.as_str().map(str::to_string).ok_or_else(|| ControlError::invalid("Each session must be a string."))).collect::<Result<_, _>>()?,
                    _ => return Err(ControlError::invalid("Missing sessions.")),
                };
                if selectors.is_empty() {
                    return Err(ControlError::invalid("Name at least one session."));
                }
                // Every selector is resolved before anything changes: one that
                // matches nothing, or more than one session, changes nothing.
                let ids = selectors.iter().map(|selector| resolve_session(selector).map(|session| session.id)).collect::<Result<Vec<_>, _>>()?;
                let archived = command == "sessions.archive";
                let by = archive_actor(sender.agent(), &ids, archived)?;
                let sessions = crate::session_archive::set_archived(self.sink.as_ref(), &ids, archived, by)
                    .map_err(ControlError::internal)?;
                if archived && !ids.is_empty() {
                    crate::local_runtime::workspaces::reclaim_archived_swarms_async(&self.manager, ids);
                }
                Ok(json!({"sessions": sessions}))
            }
            "tabs.list" => {
                let selector = required_string(&params, "session")?;
                let session = resolve_session(&selector)?;
                Ok(json!({"sessionId": session.id, "tabs": session.tabs}))
            }
            "send" => {
                let target = resolve_target(&required_string(&params, "target")?)?;
                let text = required_string(&params, "text")?;
                // As `archive_actor` tells them apart: only a person's message is a person's answer.
                let outcome = match sender.agent() {
                    Some(_) => self.manager.send_from_agent(&target.session.id, &target.tab.id, text),
                    None => self.manager.send_from_person(&target.session.id, &target.tab.id, text, Vec::new(), None, Vec::new(), None),
                }
                .map_err(ControlError::internal)?;
                Ok(
                    json!({"sessionId": target.session.id, "tabId": target.tab.id, "outcome": outcome}),
                )
            }
            "read" => self.read(params),
            "wait" => self.wait(params),
            "permissions.list" => Ok(json!({"permissions": self.manager.pending_permissions()})),
            "permissions.allow" | "permissions.deny" => self.decide_permission(command, params),
            "worktrees.list" => self.worktrees_list(params),
            "worktrees.rename" => {
                let name = required_string(&params, "name")?;
                let (project, worktree) = resolve_worktree(&params)?;
                if !worktree.managed || worktree.is_main {
                    return Err(ControlError::invalid("Only TerminalX-managed worktrees can be renamed."));
                }
                let renamed = crate::session_ops::rename_workspace_entries(&project.path, &worktree.path, &name)
                    .map_err(workspace_error)?;
                crate::session_ops::notify_workspace_settled(&*self.sink, &project.path, &renamed.sessions);
                serde_json::to_value(renamed).map_err(ControlError::internal)
            }
            "worktrees.delete" => self.worktree_delete(params, sender),
            "review.comment" | "review.comments" | "review.answer" => self.review_comments(command, params),
            "workstreams.report.get"
            | "workstreams.report.publish"
            | "workstreams.changelog.list"
            | "workstreams.changelog.append"
            | "workstreams.portfolioManager.set" => self.workstreams(command, params, sender),
            cmd if cmd.starts_with("mcp.") => self.mcp_tool(cmd, params, request_id),
            "issues.list" => self.issues_list(params),
            // Non-deletion operations use the owner's credentials without a
            // desktop attachment. Cloud workspace capabilities stay unchanged.
            "issues.view" | "issues.comment" | "issues.status" | "issues.assign" | "issues.label" | "issues.create"
                if cfg!(feature = "desktop") || self.local_lifetime.is_some() => issue_operation(None, command, params),
            #[cfg(not(feature = "desktop"))]
            "issues.view" | "issues.comment" | "issues.status" | "issues.assign" | "issues.label" | "issues.create" => Err(ControlError::new(
                "unsupported",
                format!("{command} needs the TerminalX desktop app; terminalx-serve lists issues only."),
                None::<String>,
            )),
            "pipelines.start" | "pipelines.list" | "pipelines.show" | "pipelines.autoMerge" | "pipelines.resolveConflicts" | "pipelines.act" if cfg!(feature = "desktop") || self.local_lifetime.is_some() => self.pipelines(command, params),
            // A run's workers are sessions of a project on this computer, each in a worktree of its own:
            // the desktop's runtime has those. A cloud workspace's runtime has one checkout, and says so.
            "runs.create" | "runs.start" | "runs.show" | "runs.list" | "runs.stop" | "runs.checkFailed" | "runs.merge" | "runs.sendBack" | "runs.takeOver" | "runs.finish" | "runs.widen" | "runs.note" | "runs.skip" | "runs.cleanup" if cfg!(feature = "desktop") || self.local_lifetime.is_some() => self.runs(command, params, sender),
            "runs.create" | "runs.start" | "runs.show" | "runs.list" | "runs.stop" | "runs.checkFailed" | "runs.merge" | "runs.sendBack" | "runs.takeOver" | "runs.finish" | "runs.widen" | "runs.note" | "runs.skip" | "runs.cleanup" => Err(ControlError::new("unsupported", "Orchestration runs need projects on this computer: this runtime serves one cloud workspace.", None::<String>)),
            "bots.list" | "bots.show" | "bots.create" | "bots.rename" | "bots.pause" | "bots.resume" | "bots.delete" | "bots.pauseAll" | "bots.resumeAll" => self.bots(command, params),
            "bots.memory.list" | "bots.memory.add" | "bots.memory.forget" | "bots.memory.tidy" => self.bot_memory(command, params),
            "bots.items.list" | "bots.items.show" | "bots.items.add" | "bots.items.set" | "bots.items.ask" | "bots.items.plan" | "bots.items.ask-merge" | "bots.items.check" | "bots.items.comment" | "bots.items.done" => self.bot_items(command, params),
            "bots.handoff" | "bots.tell" | "bots.handoffs" => self.bot_handoffs(command, params),
            "bots.suggest" => self.bot_suggest(params),
            "bots.fixes.log" | "bots.fixes.list" | "bots.fixes.dismiss" | "bots.fixes.apply" => self.bot_fixes(command, params),
            "bots.post" | "bots.reply" => self.bot_channels(command, params),
            "bots.message" => self.bot_message(params),
            "bots.dutyOff" => self.bot_duty_off(params),
            "bots.checkins.add" | "bots.checkins.list" | "bots.checkins.run" | "bots.checkins.cancel" => self.bot_checkins(command, params),
            "automations.list"
            | "automations.show"
            | "automations.runs"
            | "automations.create"
            | "automations.update"
            | "automations.setEnabled"
            | "automations.run"
            | "automations.delete" => self.automations(command, params, sender),
            other => Err(ControlError::invalid(format!(
                "Unknown control command {other}."
            ))),
        }
    }

    /// Automations (`automations.*`): list, inspect, create, update, toggle,
    /// run now, or delete automations through the live runtime host so the
    /// process write lock, `"Start from now"` source baseline reset, and
    /// `automations_changed` UI refresh all run cleanly.
    fn automations(&self, command: &str, params: Value, sender: Sender<'_>) -> Result<Value, ControlError> {
        use crate::automations::{
            self,
            sources::{AutomationEventSource, IssueEvent, PullRequestEvent},
            Automation, AutomationInput, AutomationSchedule, AutomationWorkspace,
            ScheduleKind, SchedulePreset,
        };
        use crate::store::automations as automation_store;

        let caller = Caller::of(&self.manager, &params);
        let is_read = matches!(command, "automations.list" | "automations.show" | "automations.runs");
        // S-08: block orchestration workers even when resolved by OS peer-PID without a scoped tab token.
        if !is_read && caller.is_orchestration_worker(&params) {
            return Err(ControlError::new(
                "forbidden",
                format!("An orchestration worker cannot invoke `{command}`."),
                Some("Leave automation changes to the lead session or a person.".into()),
            ));
        }
        let is_agent = matches!(sender, Sender::Agent(_)) || caller.cap.is_some() || caller.placed.is_some();
        let caller_effective_mode: Option<String> = caller.cap.as_ref().map(|cap| {
            let mut mode = cap.permission_mode.clone();
            if let Ok(entry) = index::get(&cap.session_id) {
                if let Some(tab) = entry.tab(&cap.tab_id) {
                    if permission_mode_rank(&tab.permission_mode) < permission_mode_rank(&mode)
                        || (mode == "bypassPermissions" && tab.permission_mode == "auto")
                    {
                        mode = tab.permission_mode.clone();
                    }
                }
            }
            mode
        });

        let host = self.manager.automation_host();
        let resolve_in = |pool: &[Automation], trimmed: &str| -> Result<Option<Automation>, ControlError> {
            if let Some(exact) = pool.iter().find(|a| a.id == trimmed) {
                return Ok(Some(exact.clone()));
            }
            let by_prefix: Vec<Automation> = pool
                .iter()
                .filter(|a| a.id.starts_with(trimmed))
                .cloned()
                .collect();
            if by_prefix.len() == 1 {
                return Ok(Some(by_prefix.into_iter().next().unwrap()));
            }
            if by_prefix.len() > 1 {
                return Err(ControlError::new(
                    "ambiguous_selector",
                    format!("Multiple automations match id prefix `{trimmed}`."),
                    Some("Pass the full automation id from `terminalx automations list --json`.".into()),
                ));
            }
            let by_name: Vec<Automation> = pool
                .iter()
                .filter(|a| a.name.eq_ignore_ascii_case(trimmed))
                .cloned()
                .collect();
            if by_name.len() == 1 {
                return Ok(Some(by_name.into_iter().next().unwrap()));
            }
            if by_name.len() > 1 {
                return Err(ControlError::new(
                    "ambiguous_selector",
                    format!("Multiple automations are named `{trimmed}`."),
                    Some("Pass the automation id from `terminalx automations list --json`.".into()),
                ));
            }
            Ok(None)
        };
        let resolve_automation = |selector: &str, prefer_non_duty: bool| -> Result<Automation, ControlError> {
            let trimmed = selector.trim();
            if trimmed.is_empty() {
                return Err(ControlError::invalid("automation id or name is required."));
            }
            let all = automation_store::list().map_err(ControlError::internal)?;
            if prefer_non_duty {
                let standalone: Vec<Automation> = all
                    .iter()
                    .filter(|a| !crate::bots::duties::is_duty(a))
                    .cloned()
                    .collect();
                if let Some(found) = resolve_in(&standalone, trimmed)? {
                    return Ok(found);
                }
            }
            resolve_in(&all, trimmed)?
                .ok_or_else(|| ControlError::not_found(format!("Automation `{trimmed}` not found.")))
        };

        let automation_selector = |p: &Value| -> Result<String, ControlError> {
            optional_string(p, "automation")
                .or_else(|| optional_string(p, "id"))
                .ok_or_else(|| ControlError::invalid("automation id or name is required."))
        };

        let resolve_automation_project_path = |raw: &str, require_registered: bool| -> Result<String, ControlError> {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(ControlError::invalid("project or projectPath is required."));
            }
            if let Ok(project) = resolve_project(trimmed) {
                return Ok(project.path);
            }
            if require_registered {
                return Err(ControlError::not_found(format!(
                    "Project `{trimmed}` is not a registered TerminalX project. Pass a project from `terminalx projects list`."
                )));
            }
            let path = Path::new(trimmed);
            if path.is_absolute() && path.is_dir() {
                return Ok(canonical_or_original(trimmed));
            }
            Err(ControlError::not_found(format!(
                "Project `{trimmed}` not found. Pass a registered project name/path or an existing absolute directory path."
            )))
        };

        let validate_event_source = |source: &AutomationEventSource| -> Result<(), ControlError> {
            match source {
                AutomationEventSource::Unsupported(_) => Err(ControlError::invalid(
                    "Unsupported `eventTrigger.source.kind` or malformed event source fields.",
                )),
                AutomationEventSource::GithubPullRequest(pr) => {
                    if let Some(PullRequestEvent::Unsupported(bad)) =
                        pr.events.iter().find(|ev| matches!(ev, PullRequestEvent::Unsupported(_)))
                    {
                        return Err(ControlError::invalid(format!(
                            "Unsupported pull request event `{bad}`. Use opened, pushed, updated, closed, reviewRequested, or checkFailed."
                        )));
                    }
                    Ok(())
                }
                AutomationEventSource::LinearIssue(s) => {
                    if let Some(IssueEvent::Unsupported(bad)) =
                        s.events.iter().find(|ev| matches!(ev, IssueEvent::Unsupported(_)))
                    {
                        return Err(ControlError::invalid(format!(
                            "Unsupported issue event `{bad}`. Use created, updated, or deleted."
                        )));
                    }
                    Ok(())
                }
                AutomationEventSource::GithubIssue(s) => {
                    if let Some(IssueEvent::Unsupported(bad)) =
                        s.events.iter().find(|ev| matches!(ev, IssueEvent::Unsupported(_)))
                    {
                        return Err(ControlError::invalid(format!(
                            "Unsupported issue event `{bad}`. Use created, updated, or deleted."
                        )));
                    }
                    Ok(())
                }
                AutomationEventSource::JiraIssue(s) => {
                    if let Some(IssueEvent::Unsupported(bad)) =
                        s.events.iter().find(|ev| matches!(ev, IssueEvent::Unsupported(_)))
                    {
                        return Err(ControlError::invalid(format!(
                            "Unsupported issue event `{bad}`. Use created, updated, or deleted."
                        )));
                    }
                    Ok(())
                }
                AutomationEventSource::Bot(_) => Ok(()),
            }
        };

        let normalize_schedule = |value: Option<Value>, has_trigger: bool, existing: Option<&AutomationSchedule>| -> Result<AutomationSchedule, ControlError> {
            let now_rfc3339 = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            match value {
                Some(Value::Null) | None => {
                    if let Some(prev) = existing {
                        return Ok(prev.clone());
                    }
                    if has_trigger {
                        return Ok(AutomationSchedule {
                            kind: ScheduleKind::Preset,
                            preset: Some(SchedulePreset::Daily),
                            cron: None,
                            hour: Some(9),
                            minute: Some(0),
                            weekdays: Vec::new(),
                            timezone: "UTC".into(),
                            dtstart: now_rfc3339,
                            unknown: Default::default(),
                        });
                    }
                    Err(ControlError::invalid(
                        "Provide `schedule` (preset, cron, or once) or a trigger (`eventTrigger` or `issueTrigger`).",
                    ))
                }
                Some(Value::Object(mut map)) => {
                    if map.get("timezone").and_then(Value::as_str).map(str::trim).is_none_or(str::is_empty) {
                        map.insert("timezone".into(), json!("UTC"));
                    }
                    if map.get("dtstart").and_then(Value::as_str).map(str::trim).is_none_or(str::is_empty) {
                        map.insert("dtstart".into(), json!(now_rfc3339));
                    }
                    serde_json::from_value(Value::Object(map))
                        .map_err(|e| ControlError::invalid(format!("Invalid automation schedule: {e}")))
                }
                Some(other) => serde_json::from_value(other)
                    .map_err(|e| ControlError::invalid(format!("Invalid automation schedule: {e}"))),
            }
        };

        let parse_bool_field = |obj: &serde_json::Map<String, Value>, key: &str, default: bool| -> Result<bool, ControlError> {
            match obj.get(key) {
                None | Some(Value::Null) => Ok(default),
                Some(Value::Bool(v)) => Ok(*v),
                Some(_) => Err(ControlError::invalid(format!("`{key}` must be a boolean."))),
            }
        };

        let parse_u32_field = |obj: &serde_json::Map<String, Value>, key: &str, default: u32| -> Result<u32, ControlError> {
            match obj.get(key) {
                None | Some(Value::Null) => Ok(default),
                Some(Value::Number(n)) => n
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| ControlError::invalid(format!("`{key}` must be a non-negative integer."))),
                Some(_) => Err(ControlError::invalid(format!("`{key}` must be a non-negative integer."))),
            }
        };

        let build_input = |raw: &Value, existing: Option<&Automation>| -> Result<AutomationInput, ControlError> {
            let Some(top_obj) = raw.as_object() else {
                return Err(ControlError::invalid("Automation input must be a JSON object."));
            };
            let merged_obj: serde_json::Map<String, Value> = match top_obj.get("input") {
                None | Some(Value::Null) => top_obj.clone(),
                Some(Value::Object(inner)) => {
                    let mut combined = inner.clone();
                    for (k, v) in top_obj {
                        if !matches!(k.as_str(), "input" | "automation" | "id") {
                            combined.insert(k.clone(), v.clone());
                        }
                    }
                    combined
                }
                Some(_) => return Err(ControlError::invalid("`input` must be a JSON object.")),
            };
            let obj = &merged_obj;

            let name = match obj.get("name") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => existing
                    .map(|e| e.name.clone())
                    .ok_or_else(|| ControlError::invalid("Automation `name` is required."))?,
                Some(_) => return Err(ControlError::invalid("`name` must be a string.")),
            };

            let enabled = parse_bool_field(obj, "enabled", existing.map(|e| e.enabled).unwrap_or(true))?;

            // Resolve sessionId early (supporting id prefixes) so both project inference and `save_definition` get the full id.
            let resolved_session: Option<SessionEntry> = if obj.contains_key("sessionId") {
                match obj.get("sessionId") {
                    Some(Value::Null) | None => None,
                    Some(Value::String(s)) if s.trim().is_empty() => None,
                    Some(Value::String(s)) => Some(resolve_session(s.trim())?),
                    Some(_) => return Err(ControlError::invalid("`sessionId` must be a string.")),
                }
            } else {
                None
            };
            let session_id = if obj.contains_key("sessionId") {
                resolved_session.as_ref().map(|s| s.id.clone())
            } else {
                existing.and_then(|e| e.session_id.clone())
            };

            let project_path = if let Some(p) = obj
                .get("projectPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                resolve_automation_project_path(p, is_agent)?
            } else if let Some(p) = obj
                .get("project")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                resolve_automation_project_path(p, is_agent)?
            } else if let Some(prev) = existing {
                prev.project_path.clone()
            } else if let Some(session) = resolved_session.as_ref() {
                if !session.project_path.is_empty() {
                    session.project_path.clone()
                } else {
                    session.cwd.clone()
                }
            } else {
                return Err(ControlError::invalid("Automation `project` or `projectPath` is required."));
            };

            let harness = obj
                .get("harness")
                .or_else(|| obj.get("agent"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| existing.map(|e| e.harness.clone()))
                .ok_or_else(|| ControlError::invalid("Automation `harness` (or `agent`) is required."))?;

            let model = match obj.get("model") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => existing.map(|e| e.model.clone()).unwrap_or_default(),
                Some(_) => return Err(ControlError::invalid("`model` must be a string.")),
            };

            let effort = if obj.contains_key("effort") {
                match obj.get("effort") {
                    Some(Value::Null) | None => None,
                    Some(Value::String(s)) => {
                        let t = s.trim();
                        if t.is_empty() { None } else { Some(t.to_string()) }
                    }
                    Some(_) => return Err(ControlError::invalid("`effort` must be a string.")),
                }
            } else {
                existing.and_then(|e| e.effort.clone())
            };

            let explicit_mode = match obj.get("mode") {
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(Value::String(_)) | Some(Value::Null) | None => None,
                Some(_) => return Err(ControlError::invalid("`mode` must be a string.")),
            };
            let tab_forbids_bypass = caller_effective_mode
                .as_deref()
                .is_some_and(|m| m != "bypassPermissions");
            if tab_forbids_bypass && explicit_mode.as_deref() == Some("bypassPermissions") {
                return Err(ControlError::new(
                    "forbidden",
                    "A tab that is not in `bypassPermissions` mode cannot create or update an automation with `mode: bypassPermissions`.",
                    Some("Omit `mode` or use `auto` (or ask a person to change it in TerminalX).".into()),
                ));
            }
            let mode = explicit_mode
                .or_else(|| existing.map(|e| e.mode.clone()))
                .unwrap_or_else(|| {
                    if tab_forbids_bypass {
                        caller_effective_mode
                            .clone()
                            .unwrap_or_else(|| "auto".into())
                    } else {
                        index::DEFAULT_PERMISSION_MODE.into()
                    }
                });

            let prompt = match obj.get("prompt") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => existing
                    .map(|e| e.prompt.clone())
                    .ok_or_else(|| ControlError::invalid("Automation `prompt` is required."))?,
                Some(_) => return Err(ControlError::invalid("`prompt` must be a string.")),
            };

            let workspace = if let Some(ws) = obj.get("workspace").filter(|v| !v.is_null()) {
                serde_json::from_value::<AutomationWorkspace>(ws.clone())
                    .map_err(|e| ControlError::invalid(format!("Invalid workspace (expected `newWorktree` or `session`): {e}")))?
            } else if let Some(prev) = existing {
                prev.workspace
            } else if session_id.is_some() {
                AutomationWorkspace::Session
            } else {
                AutomationWorkspace::NewWorktree
            };

            let reuse_session = parse_bool_field(
                obj,
                "reuseSession",
                existing.map(|e| e.reuse_session).unwrap_or(false),
            )?;

            let archive_on_complete = parse_bool_field(
                obj,
                "archiveOnComplete",
                existing.map(|e| e.archive_on_complete).unwrap_or(false),
            )?;

            let keep_latest_run_visible = parse_bool_field(
                obj,
                "keepLatestRunVisible",
                existing.map(|e| e.keep_latest_run_visible).unwrap_or(false),
            )?;

            let base_ref = if obj.contains_key("baseRef") {
                match obj.get("baseRef") {
                    Some(Value::Null) | None => None,
                    Some(Value::String(s)) => {
                        let t = s.trim();
                        if t.is_empty() { None } else { Some(t.to_string()) }
                    }
                    Some(_) => return Err(ControlError::invalid("`baseRef` must be a string.")),
                }
            } else {
                existing.and_then(|e| e.base_ref.clone())
            };

            let precheck: Option<automations::AutomationPrecheck> = if obj.contains_key("precheck") {
                let parsed: Option<automations::AutomationPrecheck> =
                    serde_json::from_value(obj["precheck"].clone())
                        .map_err(|e| ControlError::invalid(format!("Invalid precheck: {e}")))?;
                if is_agent && parsed.is_some() {
                    return Err(ControlError::new(
                        "forbidden",
                        "Agent tabs cannot configure shell `precheck` commands on automations.",
                        Some("Ask a person to add the precheck in TerminalX.".into()),
                    ));
                }
                parsed
            } else {
                existing.and_then(|e| e.precheck.clone())
            };

            let missed_run_grace_minutes = parse_u32_field(
                obj,
                "missedRunGraceMinutes",
                existing.map(|e| e.missed_run_grace_minutes).unwrap_or(60),
            )?;

            let run_timeout_minutes = if obj.contains_key("runTimeoutMinutes") {
                serde_json::from_value(obj["runTimeoutMinutes"].clone())
                    .map_err(|e| ControlError::invalid(format!("Invalid runTimeoutMinutes: {e}")))?
            } else {
                existing.and_then(|e| e.run_timeout_minutes)
            };

            let issue_trigger = if obj.contains_key("issueTrigger") {
                serde_json::from_value(obj["issueTrigger"].clone())
                    .map_err(|e| ControlError::invalid(format!("Invalid issueTrigger: {e}")))?
            } else {
                existing.and_then(|e| e.issue_trigger.clone())
            };

            let event_trigger = if obj.contains_key("eventTrigger") {
                let parsed: Option<automations::AutomationEventTrigger> =
                    serde_json::from_value(obj["eventTrigger"].clone())
                        .map_err(|e| ControlError::invalid(format!("Invalid eventTrigger: {e}")))?;
                if let Some(ref trigger) = parsed {
                    validate_event_source(&trigger.source)?;
                }
                Some(parsed)
            } else {
                existing.map(|e| e.event_trigger.clone())
            };

            let pipeline: Option<crate::issue_pipeline::LaunchOptions> = if obj.contains_key("pipeline") {
                let parsed: Option<crate::issue_pipeline::LaunchOptions> =
                    serde_json::from_value(obj["pipeline"].clone())
                        .map_err(|e| ControlError::invalid(format!("Invalid pipeline: {e}")))?;
                if is_agent && parsed.as_ref().is_some_and(|p| p.auto_merge) {
                    return Err(ControlError::new(
                        "forbidden",
                        "Agent tabs cannot turn on `pipeline.autoMerge` on an automation.",
                        Some("Ask a person to enable automatic merge in TerminalX.".into()),
                    ));
                }
                parsed
            } else {
                existing.and_then(|e| e.pipeline.clone())
            };

            let has_trigger = issue_trigger.is_some()
                || event_trigger.as_ref().is_some_and(Option::is_some);
            let schedule = normalize_schedule(
                obj.get("schedule").cloned(),
                has_trigger,
                existing.map(|e| &e.schedule),
            )?;

            // Absent keeps what is stored.
            let tickets = match obj.get("tickets") {
                None => None,
                Some(value) => Some(serde_json::from_value(value.clone()).map_err(|e| ControlError::invalid(format!("Invalid tickets: {e}")))?),
            };

            Ok(AutomationInput {
                name,
                enabled,
                project_path,
                harness,
                model,
                effort,
                mode,
                prompt,
                workspace,
                session_id,
                reuse_session,
                archive_on_complete,
                keep_latest_run_visible,
                base_ref,
                schedule,
                precheck,
                missed_run_grace_minutes,
                run_timeout_minutes,
                issue_trigger,
                event_trigger,
                pipeline,
                tickets,
            })
        };

        let check_bot_read = |automation: &Automation| -> Result<(), ControlError> {
            if let Some(bot_id) = caller.bot.as_deref() {
                if crate::bots::duties::is_duty(automation)
                    && crate::bots::duties::owner(automation).is_none_or(|o| o.id != bot_id)
                {
                    return Err(caller.forbidden("read another bot's duty"));
                }
            }
            Ok(())
        };

        match command {
            "automations.list" => {
                let include_duties = match params.get("includeDuties") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(v)) => *v,
                    Some(_) => return Err(ControlError::invalid("`includeDuties` must be a boolean.")),
                };
                let project_filter = optional_string(&params, "project")
                    .map(|sel| resolve_automation_project_path(&sel, false))
                    .transpose()?;
                let mut list = automation_store::list().map_err(ControlError::internal)?;
                if !include_duties {
                    list.retain(|a| !crate::bots::duties::is_duty(a));
                } else if let Some(bot_id) = caller.bot.as_deref() {
                    list.retain(|a| {
                        !crate::bots::duties::is_duty(a)
                            || crate::bots::duties::owner(a).is_some_and(|o| o.id == bot_id)
                    });
                }
                if let Some(path) = project_filter {
                    let canon = projects::canonical(&path).unwrap_or(path);
                    list.retain(|a| {
                        projects::canonical(&a.project_path).unwrap_or_else(|_| a.project_path.clone()) == canon
                    });
                }
                Ok(json!({ "automations": list }))
            }
            "automations.show" => {
                let selector = automation_selector(&params)?;
                let automation = resolve_automation(&selector, false)?;
                check_bot_read(&automation)?;
                Ok(json!({ "automation": automation }))
            }
            "automations.runs" => {
                let selector = automation_selector(&params)?;
                let automation = resolve_automation(&selector, false)?;
                check_bot_read(&automation)?;
                let limit = params
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| usize::try_from(n).unwrap_or(100).clamp(1, 100))
                    .unwrap_or(50);
                let mut runs = automation_store::list_runs(&automation.id)
                    .map_err(ControlError::internal)?;
                runs.truncate(limit);
                Ok(json!({ "automationId": automation.id, "runs": runs }))
            }
            "automations.create" => {
                let input = build_input(&params, None)?;
                let created = automations::save_definition(&host, None, input)
                    .map_err(|e| ControlError::invalid(format!("{e:#}")))?;
                Ok(json!({ "automation": created, "days": automations::cron_days(&created.schedule) }))
            }
            "automations.update" => {
                let selector = automation_selector(&params)?;
                let existing = resolve_automation(&selector, true)?;
                let input = build_input(&params, Some(&existing))?;
                let updated = automations::save_definition(&host, Some(&existing.id), input)
                    .map_err(|e| ControlError::invalid(format!("{e:#}")))?;
                Ok(json!({ "automation": updated, "days": automations::cron_days(&updated.schedule) }))
            }
            "automations.setEnabled" => {
                let selector = automation_selector(&params)?;
                let enabled = params
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| ControlError::invalid("`enabled` boolean is required."))?;
                let existing = resolve_automation(&selector, true)?;
                let mut patch = json!({ "enabled": enabled });
                if let Some(obj) = patch.as_object_mut() {
                    obj.insert("automation".into(), json!(existing.id));
                }
                let input = build_input(&patch, Some(&existing))?;
                let updated = automations::save_definition(&host, Some(&existing.id), input)
                    .map_err(|e| ControlError::invalid(format!("{e:#}")))?;
                Ok(json!({ "automation": updated }))
            }
            "automations.run" => {
                let selector = automation_selector(&params)?;
                let existing = resolve_automation(&selector, true)?;
                let run = automations::precheck::run_now(&host, &existing.id)
                    .map_err(|e| ControlError::new("unavailable", format!("{e:#}"), None::<String>))?;
                Ok(json!({ "run": run }))
            }
            "automations.delete" => {
                let selector = automation_selector(&params)?;
                let existing = resolve_automation(&selector, true)?;
                automations::remove_definition(&host, &existing.id)
                    .map_err(|e| ControlError::invalid(format!("{e:#}")))?;
                Ok(json!({ "id": existing.id, "deleted": true }))
            }
            other => Err(ControlError::invalid(format!(
                "Unknown automations command {other}."
            ))),
        }
    }

    /// Bots (`bots`, PRO-466): hire, list, rename, pause and delete them. With
    /// Settings → Bots off every one answers `bots_off`.
    ///
    /// PRO-468: anyone may pause. A resume, or every bot's, is never applied
    /// from here: it is recorded on the bot and the owner answers it in the
    /// app (the window's own Resume needs no confirmation). A session that
    /// works for a bot (`Caller`) is refused hiring, deleting and resuming;
    /// its pause is recorded as the bot's when its launch secret proves it.
    fn bots(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new("bots_off", bots::off_message(), Some(if bots::SUPPORTED { "Ask the person to turn Bots on; do not edit settings.json for them." } else { "Use TerminalX on a Mac or Linux for bots." }.into())));
        }
        let sink = self.sink.as_ref();
        // Only the caller's own mistakes are `invalid_arguments`: an unreadable store or a failed write is not.
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let named = || -> Result<bots::Bot, ControlError> {
            let selector = required_string(&params, "bot")?;
            match bots::named(&selector).map_err(failed)? {
                Named::One(bot) => Ok(*bot),
                Named::Several => Err(ControlError::new("ambiguous_selector", bots::several_named(&selector), Some("Use the id from `terminalx bots list --json`.".into()))),
                Named::Nobody => Err(ControlError::not_found(bots::nobody_named(&selector))),
            }
        };
        let shown = |bot: &bots::Bot| json!({"bot": bot, "home": bots::home(bot)});
        // The bot the caller's session works for, by its own claim (a session
        // id in its environment), which only ever takes rights away. A pause
        // is recorded as the bot's only when the tab's launch secret proves it.
        let caller = Caller::of(&self.manager, &params);
        let by = caller.verified_bot().unwrap_or_else(|| bots::OWNER.into());
        let waiting = "Waiting for you to confirm in TerminalX: a resume asked for from the command line is applied only when you press Resume in the app.";
        // Where no window can confirm a resume (Linux, a headless runtime),
        // none is asked for: a person's own terminal resumes at once, as it
        // pairs there (`terminalx-serve pair`), and nothing else does (PRO-489).
        let confirmable = resume_confirmable();
        let unconfirmable = || ControlError::new(
            "person_required",
            "No TerminalX window here can confirm that you asked to resume a bot, so it is resumed only from a terminal of your own: this command came from a TerminalX pane, or a process with no terminal.",
            Some("Run `terminalx bots resume` in a terminal of your own (not a TerminalX tab), or resume it in TerminalX on a Mac.".into()),
        );
        let answer = match command {
            "bots.list" => json!(bots::listing().map_err(failed)?),
            "bots.show" => shown(&named()?),
            "bots.create" => {
                caller.person_only("hire bots")?;
                shown(&bots::chat::hire(sink, &required_string(&params, "role")?, &required_string(&params, "name")?).map_err(failed)?)
            }
            "bots.rename" => {
                // A new name is the owner's to give (`bots::gives_more`).
                caller.person_only("rename bots")?;
                let patch = bots::BotPatch { name: Some(required_string(&params, "name")?), ..Default::default() };
                json!({"bot": bots::update(sink, &named()?.id, patch).map_err(failed)?})
            }
            // What it stopped is said on the pause (PRO-474), as the window's Pause says it.
            "bots.pause" => json!({"bot": bots::enforce::pause(&self.manager, Some(&named()?.id), &by, bots::pause::FROM_CLI).map_err(failed)?}),
            // Never applied from here: the owner answers in the app.
            "bots.resume" => {
                caller.person_only("resume bots")?;
                if !confirmable {
                    if !caller.in_a_terminal_of_its_own() {
                        return Err(unconfirmable());
                    }
                    let bot = bots::resume(sink, &named()?.id).map_err(failed)?;
                    let message = if bot.paused.is_none() { "Resumed." } else { "Still paused." };
                    return Ok(json!({"bot": bot, "waiting": false, "message": message}));
                }
                let bot = bots::request_resume(sink, &named()?.id, "cli").map_err(failed)?;
                let asked = bot.paused.is_some();
                json!({"bot": bot, "waiting": asked, "message": if asked { waiting } else { "Not paused: nothing to resume." }})
            }
            "bots.delete" => {
                caller.person_only("delete bots")?;
                let bot = named()?;
                let was_a_bot = bots::enforce::is_a_bot(&bot.id);
                bots::enforce::before_delete(&self.manager, &bot.id);
                let deleted = bots::delete(sink, &bot.id);
                // A bot whose record is gone is cleaned up after even when moving its home or history failed, so
                // that failure is not also its chats left open and its work left running.
                if bots::enforce::removed(was_a_bot, deleted.is_ok(), &bot.id) {
                    bots::enforce::after_delete(sink, &bot.id);
                    bots::handoffs::deliver_waiting_all(&self.manager);
                    if deleted.is_err() {
                        bots::enforce::reconcile(&self.manager, Some(&bot.id));
                    }
                }
                deleted.map_err(failed)?;
                json!({"deleted": bot.id, "name": bot.name})
            }
            "bots.pauseAll" => bots::enforce::pause(&self.manager, None, &by, bots::pause::FROM_CLI).map_err(failed)?,
            _ => {
                caller.person_only("resume bots")?;
                if !confirmable {
                    if !caller.in_a_terminal_of_its_own() {
                        return Err(unconfirmable());
                    }
                    let mut listing = json!(bots::resume_all(sink).map_err(failed)?);
                    listing["waiting"] = json!(false);
                    listing["message"] = json!("Every bot is resumed.");
                    return Ok(listing);
                }
                let paused: Vec<String> = bots::listing().map_err(failed)?.bots.into_iter().filter(|bot| bot.paused.is_some()).map(|bot| bot.id).collect();
                for id in &paused {
                    bots::request_resume(sink, id, "cli").map_err(failed)?;
                }
                let mut listing = json!(bots::listing().map_err(failed)?);
                listing["waiting"] = json!(!paused.is_empty());
                listing["message"] = json!(if paused.is_empty() { "No bot is paused." } else { waiting });
                listing
            }
        };
        // A delete reaches that bot's running sessions now (a pause did, in `enforce::pause`).
        if command == "bots.delete" {
            bots::enforce::reconcile(&self.manager, answer["deleted"].as_str());
        }
        Ok(answer)
    }

    /// A bot's memory from the command line (`terminalx bots memory`,
    /// PRO-470). Who asks is the [`Caller`], never what the params say: a
    /// caller placed in a bot's session, or one a bot started, is that bot,
    /// reaches only its own memory and is recorded as it, from the session it
    /// runs in. One that only claims a bot's session is refused unless the
    /// tab's launch secret proves the claim, never taken for the owner. Any
    /// other caller is the owner, and names the bot.
    fn bot_memory(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, memory, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new("bots_off", bots::off_message(), Some("Ask the person to turn Bots on; do not edit settings.json for them.".into())));
        }
        let sink = self.sink.as_ref();
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let caller = Caller::of(&self.manager, &params);
        caller.refuse_gone()?;
        if caller.bot.is_some() && !caller.verified {
            return Err(ControlError::new(
                "unauthorized",
                "This command says it runs in a bot's session, but its tab could not prove it.",
                Some("Run it from the bot's own chat as the app started it, or from your own terminal.".into()),
            ));
        }
        let named = match optional_string(&params, "bot") {
            Some(selector) => Some(match bots::named(&selector).map_err(failed)? {
                Named::One(bot) => *bot,
                Named::Several => return Err(ControlError::new("ambiguous_selector", bots::several_named(&selector), Some("Use the id from `terminalx bots list --json`.".into()))),
                Named::Nobody => return Err(ControlError::not_found(bots::nobody_named(&selector))),
            }),
            None => None,
        };
        let (bot, by, source, working) = match (&caller.bot, named) {
            (Some(own), Some(bot)) if bot.id != *own => return Err(ControlError::new("forbidden", "A bot reads and writes only its own memory.", None::<String>)),
            (Some(own), _) => {
                // The session it runs in: where the kernel placed it, else the one its proved claim names.
                let entry = caller.session.as_deref().and_then(|session| index::get(session).ok());
                // The duty's id, under `botDuty` (`{"id"}`, PRO-471).
                let duty = entry.as_ref().and_then(|entry| entry.unknown.get("botDuty")).and_then(|duty| duty.get("id").or(Some(duty))).and_then(Value::as_str).map(str::to_owned);
                let source = crate::bots::changes::Source {
                    kind: if duty.is_some() { "duty".into() } else { "chat".into() },
                    session: caller.session.clone(),
                    tab: caller.tab(&params),
                    title: entry.as_ref().map(|entry| entry.title.clone()),
                    duty,
                    unknown: Default::default(),
                };
                let bot = bots::get(own).map_err(failed)?;
                // The place its conversation works in (PRO-483); a session that cannot be read keeps the bot's own notes only.
                let working = entry.as_ref().map_or(memory::Place::Bot, |entry| crate::bots::chat::session_place(&bot, entry));
                (bot, own.clone(), source, working)
            }
            (None, Some(bot)) => {
                // The owner's writes come from a person: not from a process outside every pane with no terminal of its own.
                if command != "bots.memory.list" {
                    caller.person_only("change a bot's memory")?;
                }
                let working = memory::working_place(&bot);
                (bot, bots::OWNER.to_string(), crate::bots::changes::Source::of("cli"), working)
            }
            (None, None) => return Err(ControlError::invalid("Name the bot with --bot BOT.")),
        };
        let place = memory::Place::parse(&bot, optional_string(&params, "place").as_deref().unwrap_or(memory::BOT_PLACE)).map_err(failed)?;
        if by != bots::OWNER {
            // Off means off: a bot neither reads, writes nor forgets its notes.
            if bot.memory_off {
                return Err(ControlError::new("forbidden", "Your owner turned your memory off: nothing is kept, and there is nothing to read or forget.", None::<String>));
            }
            // A conversation reaches its own notes and those of the place it works in; the others are the owner's to
            // manage, and another organisation's are never read from here (PRO-483).
            if place != memory::Place::Bot && place != working {
                return Err(match working {
                    memory::Place::Bot => ControlError::new(
                        "forbidden",
                        format!("This conversation was started in a place {} no longer works in; only the notes that go with you are yours from here.", bot.name),
                        Some("Use --place bot, or leave --place out.".into()),
                    ),
                    _ => ControlError::new(
                        "forbidden",
                        format!("This conversation works in {}; the notes of other places are not yours to read or change from here.", working.key()),
                        Some(format!("Use --place bot or --place {}, or leave --place out.", working.key())),
                    ),
                });
            }
        }
        match command {
            "bots.memory.add" => {
                let recorded = memory::add_from(sink, &bot, &place, &working, &required_string(&params, "text")?, &by, source).map_err(failed)?;
                Ok(json!({"bot": bot.id, "place": place.key(), "changes": memory::shown(&recorded)}))
            }
            "bots.memory.tidy" => {
                let plan: memory::TidyPlan = serde_json::from_value(params["plan"].clone()).map_err(|error| {
                    ControlError::invalid(format!("The tidy plan is not one TerminalX reads: {error}. It is {{\"merge\": [{{\"lines\": [{{\"line\": N, \"note\": TEXT}}, …], \"into\": TEXT}}], \"remove\": [{{\"line\": N, \"note\": TEXT}}]}}."))
                })?;
                // The owner may tidy every place; a bot, its own notes and its working place's.
                let places = if by == bots::OWNER { memory::places(&bot) } else { memory::conversation_places(&working) };
                // One tidy is one change: a run of the built-in Tidy memory makes one (PRO-477). Said as forbidden here
                // when it plainly already tidied; `memory::tidy` judges it again under the history's lock, so two tidies
                // sent at once still record one.
                let tidy_run = caller
                    .session
                    .as_deref()
                    .filter(|_| by != bots::OWNER)
                    .filter(|session| index::get(session).ok().as_ref().and_then(crate::bots::builtins::of_session).is_some_and(|run| run.kind == crate::bots::builtins::Builtin::TidyMemory));
                if let Some(session) = tidy_run {
                    let tidied = crate::bots::changes::read_log(&bot.id).map_err(ControlError::internal)?.changes.iter().any(|change| change.kind == memory::TIDY_KIND && change.source.session.as_deref() == Some(session));
                    if tidied {
                        return Err(ControlError::new("forbidden", "This run already tidied your memory: one tidy is one change. Reply with what you merged and removed.", None::<String>));
                    }
                }
                let recorded = memory::tidy(sink, &bot, &plan, &places, &by, source, tidy_run).map_err(failed)?;
                Ok(json!({"bot": bot.id, "changes": memory::shown(&recorded)}))
            }
            "bots.memory.forget" => {
                // `--line N` counts from 1, as the list shows the lines.
                let index = match params["number"].as_u64() {
                    Some(0) => return Err(ControlError::invalid("Lines are counted from 1.")),
                    Some(number) => Some(number as usize - 1),
                    None => None,
                };
                let recorded = memory::forget(sink, &bot, &place, &required_string(&params, "line")?, index, &by, source).map_err(failed)?;
                Ok(json!({"bot": bot.id, "place": place.key(), "changes": memory::shown(&recorded)}))
            }
            _ => {
                let view = memory::view(sink, &bot).map_err(failed)?;
                let shown = view.memory.places.iter().find(|shown| shown.key == place.key());
                Ok(json!({
                    "bot": bot.id,
                    "name": bot.name,
                    "off": bot.memory_off,
                    "place": place.key(),
                    "file": shown.map(|shown| shown.path.clone()),
                    "lines": shown.map(|shown| shown.lines.clone()).unwrap_or_default(),
                    // Earlier notes of this place that could not be moved to it (PRO-512); null when there are none.
                    "notice": shown.and_then(|shown| shown.notice.clone()),
                    "budget": memory::BUDGET,
                    // A bot is told of its own places only: not which other organisations it keeps notes in (PRO-483).
                    "places": view.memory.places.iter().filter(|shown| by == bots::OWNER || memory::conversation_places(&working).iter().any(|place| place.key() == shown.key)).map(|shown| json!({"place": shown.key, "lines": shown.lines.len(), "read": shown.read})).collect::<Vec<_>>(),
                }))
            }
        }
    }

    /// A bot's work items (`terminalx bots items`, PRO-469). Only a bot edits
    /// its list, and only its own: the bot is the one `Caller` places the
    /// command in (its session, or a claim its tab's launch secret proves),
    /// never one the command names. A paused bot changes nothing. Anyone else
    /// (the owner's terminal) reads a list by naming the bot with `--bot`;
    /// the owner answers and gives work in the app.
    fn bot_items(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new("bots_off", bots::off_message(), Some("Ask the person to turn Bots on; do not edit settings.json for them.".into())));
        }
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let action = command.trim_start_matches("bots.items.");
        let reads = matches!(action, "list" | "show");
        let caller = Caller::of(&self.manager, &params);
        caller.refuse_gone()?;
        let named = match optional_string(&params, "bot") {
            Some(selector) => Some(match bots::named(&selector).map_err(failed)? {
                Named::One(bot) => *bot,
                Named::Several => return Err(ControlError::new("ambiguous_selector", bots::several_named(&selector), Some("Use the id from `terminalx bots list --json`.".into()))),
                Named::Nobody => return Err(ControlError::not_found(bots::nobody_named(&selector))),
            }),
            None => None,
        };
        let bot = match (caller.verified_bot(), caller.bot.as_deref(), named) {
            // Held to its own bot, whatever it names.
            (Some(own), _, Some(bot)) if bot.id != own => return Err(caller.forbidden("read or change another bot's work items")),
            (Some(own), _, _) => bots::get(&own).map_err(failed)?,
            // It says it works for a bot, and cannot prove it: neither that bot nor the owner.
            (None, Some(_), _) => {
                return Err(ControlError::new(
                    "unauthorized",
                    "This command says it runs in a bot's session, but its tab could not prove it.",
                    Some("Run it from the bot's own session as TerminalX started it.".into()),
                ))
            }
            (None, None, Some(bot)) if reads => bot,
            (None, None, Some(_)) => {
                return Err(ControlError::new(
                    "forbidden",
                    "Only a bot changes its own work list, from its own sessions. Answer, comment, give work or stop an item in TerminalX.",
                    Some("Open the bot in TerminalX.".into()),
                ))
            }
            (None, None, None) => return Err(ControlError::invalid("Name the bot with --bot BOT, or run this from one of the bot's sessions.")),
        };
        if !reads {
            caller.refuse_while_paused("change its work items")?;
        }
        // A bot's conversation sees and changes only the items of the place it works in (PRO-483); a session that
        // cannot be read, none. The owner's read (`--bot`) sees them all.
        let place = caller.verified_bot().map(|_| caller.session.as_deref().and_then(|session| index::get(session).ok()).map_or(crate::bots::memory::Place::Bot, |entry| crate::bots::chat::session_place(&bot, &entry)));
        crate::bots::items::cli(self.sink.as_ref(), &bot, caller.session.clone(), place.as_ref(), action, &params).map_err(failed)
    }

    /// Bounded, self-scheduled bot check-ins (`terminalx bots checkins …`).
    /// From one of a bot's sessions, every operation is scoped to that bot; from
    /// the owner's terminal, `--bot` selects a bot (or `list`/`run`/`cancel`
    /// act across bots by session or check-in id).
    fn bot_checkins(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, checkins, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new(
                "bots_off",
                bots::off_message(),
                Some("Ask the person to turn Bots on; do not edit settings.json for them.".into()),
            ));
        }
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let action = command.trim_start_matches("bots.checkins.");
        let caller = Caller::of(&self.manager, &params);
        caller.refuse_gone()?;
        let named = match optional_string(&params, "bot") {
            Some(selector) => Some(match bots::named(&selector).map_err(failed)? {
                Named::One(bot) => *bot,
                Named::Several => {
                    return Err(ControlError::new(
                        "ambiguous_selector",
                        bots::several_named(&selector),
                        Some("Use the id from `terminalx bots list --json`.".into()),
                    ))
                }
                Named::Nobody => return Err(ControlError::not_found(bots::nobody_named(&selector))),
            }),
            None => None,
        };
        let verified_bot = match (caller.verified_bot(), caller.bot.as_deref()) {
            (Some(own), _) => {
                if let Some(ref asked) = named {
                    if asked.id != own {
                        return Err(caller.forbidden("read or change another bot's check-ins"));
                    }
                }
                Some(bots::get(&own).map_err(failed)?)
            }
            (None, Some(_)) => {
                return Err(ControlError::new(
                    "unauthorized",
                    "This command says it runs in a bot's session, but its tab could not prove it.",
                    Some("Run it from the bot's own session as TerminalX started it.".into()),
                ));
            }
            (None, None) => None,
        };
        let scoped_bot_id = verified_bot.as_ref().map(|b| b.id.as_str());
        let now = chrono::Utc::now();
        match action {
            "list" => {
                let bot_filter = verified_bot.as_ref().or(named.as_ref()).map(|b| b.id.as_str());
                let session_filter = optional_string(&params, "session");
                let include_closed = params["all"].as_bool().unwrap_or(false);
                let rows = checkins::list(bot_filter, session_filter.as_deref(), include_closed).map_err(failed)?;
                Ok(json!({ "checkins": rows }))
            }
            "add" => {
                if verified_bot.is_some() {
                    caller.refuse_while_paused("schedule a check-in")?;
                }
                let bot = verified_bot
                    .or(named)
                    .ok_or_else(|| ControlError::invalid("Name the bot with --bot BOT, or run this from one of the bot's sessions."))?;
                let title = optional_string(&params, "title").unwrap_or_default();
                let prompt = optional_string(&params, "prompt").unwrap_or_default();
                let every_seconds = if let Some(secs) = params["everySeconds"].as_u64() {
                    secs
                } else if let Some(raw) = params["every"].as_str() {
                    checkins::parse_every(raw).map_err(failed)?
                } else {
                    return Err(ControlError::invalid("bots checkins add needs --every DURATION (such as 5m)."));
                };
                let max_times = params["times"]
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| ControlError::invalid("bots checkins add needs --times N."))?;
                let silent_on_chat_apps = params["silentOnChatApps"].as_bool().unwrap_or(true);
                let caller_tab = params["caller"]["tab"].as_str().map(str::to_owned);
                let session_arg = optional_string(&params, "session").or_else(|| caller.session.clone());
                let tab_arg = optional_string(&params, "tab").or(caller_tab);
                let (session_id, tab_id) = checkins::resolve_target(
                    self.sink.as_ref(),
                    &bot,
                    session_arg.as_deref(),
                    tab_arg.as_deref(),
                )
                .map_err(failed)?;
                let created = checkins::add(
                    self.sink.as_ref(),
                    checkins::NewCheckin {
                        bot_id: bot.id,
                        session_id,
                        tab_id,
                        title,
                        prompt,
                        every_seconds,
                        max_times,
                        silent_on_chat_apps,
                    },
                    now,
                )
                .map_err(failed)?;
                Ok(json!({ "checkin": created }))
            }
            "run" => {
                if verified_bot.is_some() {
                    caller.refuse_while_paused("run a check-in")?;
                }
                let id = optional_string(&params, "id")
                    .ok_or_else(|| ControlError::invalid("bots checkins run needs the check-in's id."))?;
                let updated = checkins::run_now(&self.manager, &id, scoped_bot_id, now).map_err(failed)?;
                Ok(json!({ "checkin": updated }))
            }
            "cancel" => {
                let id = optional_string(&params, "id")
                    .ok_or_else(|| ControlError::invalid("bots checkins cancel needs the check-in's id."))?;
                let updated = checkins::cancel(self.sink.as_ref(), &id, scoped_bot_id, now).map_err(failed)?;
                Ok(json!({ "checkin": updated }))
            }
            other => Err(ControlError::invalid(format!("Unknown bots checkins action {other}."))),
        }
    }

    /// Switch one of a bot's duties off (`terminalx bots duty-off`, PRO-492).
    /// Switching a duty off gives its bot nothing (`duties::needs_person`), so
    /// a session that works for a bot may do it, for that bot's duties only:
    /// which bot is the [`Caller`]'s, never what the params say. Anyone else
    /// names the bot with `--bot`.
    fn bot_duty_off(&self, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new("bots_off", bots::off_message(), Some("Ask the person to turn Bots on; do not edit settings.json for them.".into())));
        }
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let named = |selector: &str| -> Result<bots::Bot, ControlError> {
            match bots::named(selector).map_err(failed)? {
                Named::One(bot) => Ok(*bot),
                Named::Several => Err(ControlError::new("ambiguous_selector", bots::several_named(selector), Some("Use the id from `terminalx bots list --json`.".into()))),
                Named::Nobody => Err(ControlError::not_found(bots::nobody_named(selector))),
            }
        };
        let caller = Caller::of(&self.manager, &params);
        caller.refuse_gone()?;
        let asked = optional_string(&params, "bot").filter(|bot| !bot.trim().is_empty());
        let by_itself = caller.bot.is_some();
        let bot = match (caller.bot.as_deref(), asked) {
            (Some(own), asked) => {
                let own = bots::get(own).map_err(failed)?;
                if let Some(asked) = asked {
                    if named(&asked).map_or(true, |bot| bot.id != own.id) {
                        return Err(caller.forbidden("switch off another bot's duties"));
                    }
                }
                own
            }
            // Naming the bot is a person's, as for other own-bot commands: not a process that left its tab behind (PRO-490 review).
            (None, Some(asked)) => {
                caller.person_only("switch off a bot's duty")?;
                named(&asked)?
            }
            (None, None) => return Err(ControlError::invalid("bots duty-off needs --bot BOT outside a bot's own session.")),
        };
        let duty = bots::duties::switch_off_named(&self.manager.automation_host(), &bot, &required_string(&params, "duty")?, by_itself).map_err(failed)?;
        Ok(json!({"bot": bot.id, "duty": {"id": duty.id, "name": duty.name, "enabled": duty.enabled}}))
    }

    /// A message from one bot to another (`terminalx bots message`, PRO-472):
    /// a hand-off, a question or a status, which wakes the other bot's duties
    /// that wait for one. The sender is the [`Caller`]: only a caller placed
    /// in a bot's session (or proving its claim to one) sends, and as that
    /// bot; the owner talks to a bot in its chat. What it says reaches the
    /// other bot as information from this one, never as the owner's words.
    fn bot_message(&self, params: Value) -> Result<Value, ControlError> {
        use crate::bots::{self, wakes, BotError, Named};
        if !bots::enabled() {
            return Err(ControlError::new("bots_off", bots::off_message(), Some("Ask the person to turn Bots on; do not edit settings.json for them.".into())));
        }
        let failed = |error: anyhow::Error| match bots::refusal(&error) {
            Some(BotError::Refused(message)) => ControlError::invalid(message.clone()),
            Some(BotError::NotFound(_)) => ControlError::not_found(format!("{error}")),
            Some(BotError::Off) => ControlError::new("bots_off", bots::off_message(), None::<String>),
            None => ControlError::internal(error),
        };
        let caller = Caller::of(&self.manager, &params);
        caller.refuse_gone()?;
        let Some(own) = caller.verified_bot() else {
            return Err(ControlError::new(
                "forbidden",
                "Only a bot leaves another bot a message, from its own chat or duty run. To give a bot work, write to it in its chat.",
                None::<String>,
            ));
        };
        caller.refuse_while_paused("leave another bot a message")?;
        let to = match bots::named(&required_string(&params, "bot")?).map_err(failed)? {
            Named::One(bot) => *bot,
            Named::Several => return Err(ControlError::new("ambiguous_selector", bots::several_named(&required_string(&params, "bot")?), Some("Use the id from `terminalx bots list --json`.".into()))),
            Named::Nobody => return Err(ControlError::not_found(bots::nobody_named(&required_string(&params, "bot")?))),
        };
        let from = bots::get(&own).map_err(failed)?;
        let kind = wakes::MessageKind::parse(optional_string(&params, "kind").as_deref().unwrap_or("handoff"));
        if matches!(kind, wakes::MessageKind::Other(_)) {
            return Err(ControlError::invalid("--kind is handoff, question or status."));
        }
        // The reporting line, as `bots handoff` and `bots tell` judge it (PRO-475): a hand-off goes where work may be
        // handed, a question or a status stays on the line.
        if from.id != to.id {
            let allowed = match kind {
                wakes::MessageKind::Handoff => bots::handoffs::may_hand_off(&from, &to),
                _ if bots::handoffs::on_line(&from, &to) => Ok(()),
                _ => Err(format!("{} is not on your reporting line (your lead or a bot that reports to you), so it is not sent. Ask your owner to set the line in its settings.", to.name)),
            };
            allowed.map_err(ControlError::invalid)?;
        }
        // One hop more than the message that woke the duty run it is sent from, so two bots cannot wake each other for ever.
        let hops = caller.session.as_deref().and_then(|session| index::get(session).ok()).map_or(0, |entry| wakes::hops_of_session(&entry)).saturating_add(1);
        let (message, waits) = wakes::post(self.sink.as_ref(), &from, &to, kind, &required_string(&params, "text")?, hops).map_err(failed)?;
        // Whether a duty of the other bot waits for it, and if not, why it wakes nothing.
        let note = if hops >= wakes::MAX_HOPS {
            Some(wakes::looped_text())
        } else if !waits {
            Some(format!("{} has no duty that waits for this message, so it wakes nothing; it goes unread.", to.name))
        } else {
            None
        };
        Ok(json!({"to": to.id, "toName": to.name, "message": message, "wakes": waits, "note": note}))
    }

    /// Orchestration runs (`orchestration`): a lead's plan of pieces, and the
    /// workers started for them. There is no command to approve a run: the
    /// lead runs this CLI, and a person approves its plan in the app.
    fn runs(&self, command: &str, params: Value, sender: Sender<'_>) -> Result<Value, ControlError> {
        use crate::orchestration::{engine, host::ManagerHost, plan::Plan, store};
        let host = ManagerHost::new(self.sink.clone(), self.manager.clone());
        // The session the command runs in, resolved unconditionally from the
        // authenticated scoped tab token and OS peer-PID ancestry (S-08).
        let placement = Caller::of(&self.manager, &params);
        let caller = placement.resolved_session(&params);
        // A run's worker leads no run and steers none, its own lead's included: it may read them.
        if matches!(command, "runs.create" | "runs.start" | "runs.stop" | "runs.merge" | "runs.sendBack" | "runs.takeOver" | "runs.finish" | "runs.widen" | "runs.note" | "runs.skip" | "runs.cleanup") && placement.is_orchestration_worker(&params) {
            return Err(ControlError::new("forbidden", "A worker of an orchestration run does not create, start, stop, merge, steer or clean up a run. Report what is ready; the lead decides what happens next.", None::<String>));
        }
        if command == "runs.create" {
            let lead = match optional_string(&params, "lead") {
                Some(selector) => resolve_session(&selector)?,
                None => caller.clone().ok_or_else(|| ControlError::new("lead_required", "A run needs a lead session, and this command did not run inside one.", Some("Run it in the lead's session, or name the lead with --lead SESSION.".into())))?,
            };
            // The tab is the caller's own: `--lead` naming another session says nothing of which of its tabs leads.
            let tab = caller.filter(|caller| caller.id == lead.id).and_then(|_| placement.tab(&params)).filter(|tab| lead.tab(tab).is_some());
            let plan: Plan = crate::orchestration::plan::parse(&params["plan"]).map_err(|error| ControlError::of_run(error.into()))?;
            let run = engine::create(&host, &plan, &lead.id, tab).map_err(ControlError::of_run)?;
            // Said where the lead reads it: a piece whose tier has no installed model, and what it runs on instead.
            let notes: Vec<Value> = run.pieces.iter().filter_map(|piece| Some(json!({"piece": piece.id, "note": piece.model_note.as_deref()?}))).collect();
            return Ok(json!({"run": engine::shown(&run), "approvalRequired": run.state == crate::orchestration::RunState::AwaitingApproval, "notes": notes}));
        }
        if command == "runs.list" {
            let lead = optional_string(&params, "lead").map(|selector| resolve_session(&selector)).transpose()?;
            let all = params["all"].as_bool().unwrap_or(false);
            let runs: Vec<Value> = store::list()
                .map_err(ControlError::internal)?
                .into_iter()
                .filter(|run| lead.as_ref().is_none_or(|lead| run.lead.session_id == lead.id))
                .filter(|run| all || !run.state.ended())
                // Each as it is now: a piece follows its worker.
                .map(|run| engine::refreshed(&host, &run.id).map(|run| engine::shown(&run)).map_err(ControlError::of_run))
                .collect::<Result<_, _>>()?;
            return Ok(json!({"runs": runs}));
        }
        // A worker does not judge a piece, its own or another's: that is its lead's, and TerminalX's.
        let from_worker = placement.is_orchestration_worker(&params);
        let run = match optional_string(&params, "run") {
            Some(selector) => {
                let mut matching = store::matching(&selector).map_err(ControlError::internal)?;
                match matching.len() {
                    0 => return Err(ControlError::not_found(format!("No run matches {selector}."))),
                    1 => matching.remove(0),
                    _ => return Err(ControlError::ambiguous(format!("More than one run matches {selector}."))),
                }
            }
            // Inside the lead's session the run need not be named: it leads one at a time.
            None => caller.and_then(|caller| store::for_lead(&caller.id).ok().flatten()).ok_or_else(|| ControlError::invalid("Name the run: this command did not run inside a session that leads one. `terminalx runs list --all --json` lists them."))?,
        };
        // A bot's session steers only the runs led for the same bot.
        if matches!(command, "runs.start" | "runs.note" | "runs.sendBack" | "runs.widen" | "runs.takeOver" | "runs.merge" | "runs.checkFailed" | "runs.stop" | "runs.finish" | "runs.skip" | "runs.cleanup") {
            placement.may_steer(&run)?;
        }
        // Stopping, skipping, merging, finishing, taking over or cleaning up stops workers or removes their worktrees.
        if matches!(command, "runs.stop" | "runs.skip" | "runs.merge" | "runs.finish" | "runs.takeOver" | "runs.cleanup") {
            refuse_sender_on(sender, &run_workers(&run), &format!("{} run {}", command.trim_start_matches("runs."), run.id))?;
        }
        // PRO-476: a run a bot asked its owner about starts only on their answer, and with "Start, but ask before
        // merging" merges only once they said Merge. Judged by the run, whoever calls: a process a bot starts outside
        // its sessions is not placed in one. The owner's own Start and Merge are the window's and do not come here.
        if command == "runs.start" {
            if let Some(number) = crate::bots::runs::start_awaits_owner(&run, placement.bot.as_deref()) {
                return Err(ControlError::new(
                    "awaits_owner",
                    format!("Run {} starts only on your owner's answer to item #{number}.", run.id),
                    Some("End your turn: their Approve and start, in the TerminalX window, starts it.".into()),
                ));
            }
        }
        if command == "runs.merge" {
            if let Some(number) = crate::bots::runs::merge_held_for(&run, placement.bot.as_deref()) {
                return Err(ControlError::new(
                    "merge_held",
                    format!("Your owner asked to be asked before run {} merges (item #{number}).", run.id),
                    Some(format!("Ask them with `terminalx bots items ask-merge {number}`, end your turn, and merge once they answer Merge.")),
                ));
            }
        }
        match command {
            "runs.show" => Ok(engine::shown(&engine::refreshed(&host, &run.id).map_err(ControlError::of_run)?)),
            "runs.start" => {
                self.manager.accepting_work().map_err(ControlError::internal)?;
                let start = engine::start(&host, &run.id).map_err(ControlError::of_run)?;
                let mut started = json!({"run": engine::shown(&start.run), "started": start.started, "waiting": start.waiting, "failed": start.failed});
                // A `planned` run the person changed before the lead started it (PRO-365).
                if let Some(edited) = start.edited {
                    started["edited"] = json!(edited);
                }
                Ok(started)
            }
            "runs.checkFailed" => {
                if from_worker {
                    return Err(ControlError::new("not_the_lead", "A run's worker does not report a done-check as failed. Say what does not hold in your own report: `partial` or `failed`.", None::<String>));
                }
                self.manager.accepting_work().map_err(ControlError::internal)?;
                let piece = optional_string(&params, "piece").ok_or_else(|| ControlError::invalid("Name the piece whose done-check failed."))?;
                let output = params["output"].as_str().unwrap_or_default();
                let failed = engine::check_failed(&host, &run.id, &piece, output).map_err(ControlError::of_run)?;
                Ok(json!({"run": engine::shown(&failed.run), "piece": failed.piece, "retried": failed.retried, "blocked": failed.blocked, "failed": failed.failed}))
            }
            // Git work TerminalX does itself: every accepted piece into the lead's branch, in
            // dependency order, the integration check after each. It pushes nothing.
            "runs.merge" => {
                self.manager.accepting_work().map_err(ControlError::internal)?;
                let mut options = crate::orchestration::merge::Options::new(engine::By::Cli);
                // Only the lead's own conversation is not waited for: its turn is the one asking.
                // S-08: verified from scoped tab token, OS peer-PID placement, or tab launch secret —
                // never from self-reported `params["caller"]` alone.
                options.from_lead = placement.verified_matches_session(&run.lead.session_id, run.lead.tab_id.as_deref(), &self.manager, &params);
                options.skip = params["skip"].as_array().into_iter().flatten().filter_map(|piece| piece.as_str().map(str::to_owned)).collect();
                options.recheck = params["recheck"].as_bool().unwrap_or(false);
                let merged = crate::orchestration::merge::merge(&host, &run.id, &options).map_err(ControlError::of_run)?;
                let mut value = serde_json::to_value(&merged).map_err(ControlError::internal)?;
                value["run"] = engine::shown(&merged.run);
                Ok(value)
            }
            "runs.sendBack" => {
                self.manager.accepting_work().map_err(ControlError::internal)?;
                let piece = optional_string(&params, "piece").ok_or_else(|| ControlError::invalid("Name the piece to send back to its worker."))?;
                let sent = engine::send_back(&host, &run.id, &piece).map_err(ControlError::of_run)?;
                Ok(json!({"run": engine::shown(&sent.run), "piece": sent.piece, "freshWorker": sent.fresh_worker, "blocked": sent.blocked, "failed": sent.failed}))
            }
            // A blocked piece (PRO-361), as the Run view's four actions do it.
            "runs.takeOver" | "runs.finish" | "runs.widen" | "runs.note" | "runs.skip" => {
                let piece = optional_string(&params, "piece").ok_or_else(|| ControlError::invalid("Name the piece."))?;
                match command {
                    "runs.takeOver" => {
                        self.manager.accepting_work().map_err(ControlError::internal)?;
                        // Only the run's own lead, from its own conversation, takes a piece of an approved
                        // plan over itself. Verified from scoped tab token, OS peer-PID placement, or tab launch secret (S-08).
                        let from_lead = placement.verified_matches_session(&run.lead.session_id, run.lead.tab_id.as_deref(), &self.manager, &params);
                        let run = engine::take_over(&host, &run.id, &piece, engine::By::Cli, from_lead).map_err(ControlError::of_run)?;
                        Ok(json!({"run": engine::shown(&run), "piece": piece}))
                    }
                    "runs.finish" => {
                        self.manager.accepting_work().map_err(ControlError::internal)?;
                        let from_lead = placement.verified_matches_session(&run.lead.session_id, None, &self.manager, &params);
                        let finished = engine::finish(&host, &run.id, &piece, engine::By::Cli, from_lead).map_err(ControlError::of_run)?;
                        Ok(json!({"run": engine::shown(&finished.run), "piece": finished.piece, "commit": finished.commit, "checks": finished.checks}))
                    }
                    "runs.widen" => {
                        self.manager.accepting_work().map_err(ControlError::internal)?;
                        let own: Vec<String> = params["own"].as_array().into_iter().flatten().filter_map(|path| path.as_str().map(str::to_owned)).collect();
                        let widened = engine::widen(&host, &run.id, &piece, &own, engine::By::Cli).map_err(ControlError::of_run)?;
                        Ok(json!({"run": engine::shown(&widened.run), "piece": widened.piece, "added": widened.added, "started": widened.started, "failed": widened.failed}))
                    }
                    "runs.note" => {
                        self.manager.accepting_work().map_err(ControlError::internal)?;
                        let text = params["text"].as_str().unwrap_or_default();
                        let run = engine::note(&host, &run.id, &piece, text, engine::By::Cli).map_err(ControlError::of_run)?;
                        Ok(json!({"run": engine::shown(&run), "piece": piece}))
                    }
                    _ => {
                        let skipped = engine::skip(&host, &run.id, &piece, engine::By::Cli).map_err(ControlError::of_run)?;
                        Ok(json!({"run": engine::shown(&skipped.run), "skipped": skipped.skipped}))
                    }
                }
            }
            "runs.cleanup" => {
                let cleaned = crate::orchestration::merge::cleanup(&host, &run.id, params["confirmed"].as_bool().unwrap_or(false)).map_err(ControlError::of_run)?;
                Ok(json!({"run": engine::shown(&cleaned.run), "removed": cleaned.removed, "refused": cleaned.refused}))
            }
            "runs.stop" => {
                let stop = engine::stop(&host, &run.id, engine::By::Cli).map_err(ControlError::of_run)?;
                Ok(json!({"run": engine::shown(&stop.run), "stopped": stop.stopped, "failed": stop.failed}))
            }
            other => Err(ControlError::invalid(format!("Unknown control command {other}."))),
        }
    }

    /// The session and tab a command really runs in (PRO-158): where the
    /// kernel places the process that sent it, else the tab its claim names
    /// when that tab's launch secret proves it. An unproved claim is dropped,
    /// so nothing past here can read it; `provedCaller` is null when neither
    /// holds. The window reads only `provedCaller`.
    fn with_proved_caller(&self, mut params: Value) -> Value {
        let placed = match crate::hooks::caller() {
            #[cfg(unix)]
            crate::hooks::Peer::Pid(pid) => self.manager.session_of_process(pid).ok().flatten(),
            _ => None,
        };
        let proved = match placed {
            Some(crate::session::Placed { session: Some(session), tab: Some(tab) }) => Some((session, tab)),
            _ => match (params["caller"]["session"].as_str(), params["caller"]["tab"].as_str()) {
                (Some(session), Some(tab)) if self.manager.authenticates_cli(session, tab, params["hookToken"].as_str().unwrap_or_default()) => {
                    Some((session.to_string(), tab.to_string()))
                }
                _ => None,
            },
        };
        if let Some(object) = params.as_object_mut() {
            // The bot gate below reads `caller` (with the secret); it now names only what was proved.
            match &proved {
                Some((session, tab)) => { object.insert("caller".into(), json!({"session": session, "tab": tab})); }
                None => { object.remove("caller"); }
            }
            object.insert("provedCaller".into(), proved.map_or(Value::Null, |(session, tab)| json!({"session": session, "tab": tab})));
        }
        params
    }

    /// Resolve the authenticated `(session, tab)` identity for Swarm MCP tools strictly
    /// from the tab's scoped capability token (or OS peer-PID placement), preventing
    /// any agent from spoofing another member's handle or tab identity (PRO-622).
    fn with_verified_swarm_caller(&self, mut params: Value) -> Value {
        let verified = if let Some(cap) = crate::hooks::caller_capability() {
            Some((cap.session_id, cap.tab_id))
        } else {
            match crate::hooks::caller() {
                #[cfg(unix)]
                crate::hooks::Peer::Pid(pid) => match self.manager.session_of_process(pid).ok().flatten() {
                    Some(crate::session::Placed { session: Some(s), tab: Some(t) }) => Some((s, t)),
                    _ => None,
                },
                crate::hooks::Peer::InProcess => {
                    let s = params["caller"]["session"].as_str().map(str::trim).filter(|s| !s.is_empty());
                    let t = params["caller"]["tab"].as_str().map(str::trim).filter(|s| !s.is_empty());
                    s.zip(t).map(|(s, t)| (s.to_string(), t.to_string()))
                }
                _ => None,
            }
        };
        if let Some(obj) = params.as_object_mut() {
            obj.insert(
                "verifiedCaller".into(),
                verified.map_or(Value::Null, |(session, tab)| {
                    json!({ "session": session, "tab": tab })
                }),
            );
        }
        params
    }

    fn has_webview(&self) -> bool {
        #[cfg(feature = "desktop")]
        return self.desktop.is_some();
        #[cfg(not(feature = "desktop"))]
        false
    }

    /// What the terminals hold: the PTY side from here, and the xterm side
    /// from the webview when there is one and it answers in time.
    fn terminal_status(&self) -> Value {
        let mut terminals = json!({ "backend": self.manager.terminals().stats() });
        if let Some(lifetime) = &self.local_lifetime {
            terminals["webview"] = if lifetime.window.available() {
                lifetime.window.call("window.terminalCounters", json!({})).unwrap_or(Value::Null)
            } else { Value::Null };
            return terminals;
        }
        if self.has_webview() {
            let id = crate::terminal_perf::ask(self.sink.as_ref(), "counters", json!({}));
            terminals["webview"] = crate::terminal_perf::wait(&id, crate::terminal_perf::COUNTERS_TIMEOUT).unwrap_or(Value::Null);
        }
        terminals
    }

    fn sessions_list(&self, params: Value) -> Result<Value, ControlError> {
        let stored = index::stored().map_err(ControlError::internal)?;
        let quick = params.get("quick").and_then(Value::as_bool).unwrap_or(false);
        // What the sidebar lists, or with `archived` what it lists under Show archived (#718).
        let archived = params.get("archived").and_then(Value::as_bool).unwrap_or(false);
        // Every session in the worktree, by the rule `worktrees delete` uses:
        // whatever project it belongs to, quick chats and archived ones
        // included. `--project` only says whose worktree it is.
        if optional_string(&params, "worktree").is_some() {
            if quick || archived {
                return Err(ControlError::invalid("--worktree lists every session in the worktree, quick chats and archived ones included; it cannot be combined with --quick or --archived."));
            }
            let (project, worktree) = resolve_worktree(&params)?;
            let held_ids: std::collections::HashSet<String> = crate::worktree_control::sessions_in(&stored, &worktree.path)
                .map_err(ControlError::internal)?
                .into_iter()
                .map(|session| session.id)
                .collect();
            let mut held = stored.pick(|session| held_ids.contains(&session.id)).map_err(ControlError::internal)?;
            self.manager.annotate_row_statuses(&mut held);
            let held: Vec<Value> = held.iter().map(crate::session_usage::with_cost).collect();
            return Ok(json!({"project": project.path, "worktree": worktree.path, "sessions": held}));
        }
        let project = match optional_string(&params, "project") {
            Some(selector) => {
                if quick {
                    return Err(ControlError::invalid("--quick and --project are mutually exclusive: a quick chat has no project."));
                }
                Some(resolve_project(&selector)?)
            }
            None => None,
        };
        let mut sessions = stored
            .pick(|session| {
                if let Some(project) = &project {
                    // A session may name its project through a symlink or another
                    // spelling of the same folder.
                    if !session.project().is_some_and(|path| crate::worktree_control::same_folder(path, &project.path)) {
                        return false;
                    }
                }
                if quick && !session.is_quick() {
                    return false;
                }
                session.archived == archived
            })
            .map_err(ControlError::internal)?;
        self.manager.annotate_row_statuses(&mut sessions);
        let sessions: Vec<Value> = sessions.iter().map(crate::session_usage::with_cost).collect();
        if params.get("allMachines").and_then(Value::as_bool) == Some(true) {
            return Ok(self.with_machine_sessions(sessions, archived));
        }
        Ok(json!({"sessions": sessions}))
    }

    /// `sessions list --all-machines` (PRO-356): this computer's sessions,
    /// each with `machine: null`, then every paired machine's, each naming
    /// its machine; `machines` says how each machine stands. Machines that
    /// cannot be read leave this computer's list whole, with the reason.
    fn with_machine_sessions(&self, local: Vec<Value>, archived: bool) -> Value {
        let mut sessions: Vec<Value> = local
            .into_iter()
            .map(|mut session| {
                session["machine"] = Value::Null;
                session
            })
            .collect();
        match self.window_call("machine.sessions.listAll", json!({"archived": archived})) {
            Ok(mut answer) => {
                if let Some(Value::Array(rows)) = answer.get_mut("sessions").map(Value::take) {
                    sessions.extend(rows);
                }
                json!({"sessions": sessions, "machines": answer.get("machines").cloned().unwrap_or_else(|| json!([]))})
            }
            Err(error) => json!({"sessions": sessions, "machines": [], "machinesError": error}),
        }
    }

    /// A window service from the control socket: the attached desktop's.
    fn window_call(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        if let Some(lifetime) = &self.local_lifetime {
            return lifetime.window.call(command, params);
        }
        #[cfg(feature = "desktop")]
        if let Some(desktop) = &self.desktop {
            return desktop.execute(command, params, "");
        }
        let _ = params;
        Err(ControlError::new("unsupported", format!("{command} needs the TerminalX desktop app."), None::<String>))
    }

    /// `sessions usage <session>`, or `--children-of <lead>`: the lead's own
    /// usage, a row per worker it started, and the grand total of them all.
    fn sessions_usage(&self, params: Value) -> Result<Value, ControlError> {
        use crate::session_usage::{merge, refresh_session, session_json, total};
        let refresh = |id: &str| -> Result<SessionEntry, ControlError> {
            let (session, changed) = refresh_session(id).map_err(ControlError::internal)?;
            if changed {
                self.sink.emit("session_updated", &session);
            }
            Ok(session)
        };
        let Some(selector) = optional_string(&params, "childrenOf") else {
            let session = resolve_session(&required_string(&params, "session")?)?;
            return Ok(session_json(&refresh(&session.id)?));
        };
        let sessions = index::stored().map_err(ControlError::internal)?;
        let lead = resolve_lead(&sessions, &selector)?;
        let own = if lead.exists { Some(refresh(&lead.session_id)?) } else { None };
        let workers = sessions
            .iter()
            .filter(|session| session.started_by(&lead.session_id))
            .map(|session| refresh(&session.id))
            .collect::<Result<Vec<_>, _>>()?;
        let everyone: Vec<&SessionEntry> = own.iter().chain(&workers).collect();
        let models = merge(everyone.iter().flat_map(|session| &session.tabs).filter_map(|tab| tab.usage.as_ref()).flat_map(|usage| &usage.models));
        Ok(json!({
            "parent": lead,
            "lead": own.as_ref().map(session_json),
            "workers": workers.iter().map(session_json).collect::<Vec<_>>(),
            "models": models,
            "total": total(&models),
            "estimate": true,
        }))
    }

    /// `sessions list --children-of`: the sessions a lead started (PRO-270),
    /// in every project and worktree, quick chats and archived ones included.
    fn sessions_children(&self, params: Value) -> Result<Value, ControlError> {
        let sessions = index::stored().map_err(ControlError::internal)?;
        let lead = resolve_lead(&sessions, &required_string(&params, "childrenOf")?)?;
        let children = sessions.pick(|session| session.started_by(&lead.session_id)).map_err(ControlError::internal)?;
        let workers: Vec<_> = children.iter().map(|session| self.worker(session)).collect();
        Ok(json!({"parent": lead, "workers": workers, "sessions": children}))
    }

    /// One row of `sessions list --children-of`: what a lead asks of a worker
    /// without reading its whole entry. Model, effort and status are those of
    /// the session's own agent, the first it was given.
    fn worker(&self, session: &SessionEntry) -> Value {
        let agents = || session.tabs.iter().filter(|tab| !tab.is_terminal());
        let tab = agents().min_by(|a, b| a.created.cmp(&b.created));
        json!({
            "sessionId": session.id, "title": session.title, "kind": session.kind,
            "tabId": tab.map(|tab| &tab.id), "agent": tab.map(|tab| &tab.harness),
            "status": tab.map(|tab| tab.status), "model": tab.map(|tab| &tab.model), "effort": tab.and_then(|tab| tab.effort.as_ref()),
            "running": agents().any(|tab| self.manager.is_running(&session.id, &tab.id)),
            "worktree": session.worktree_name, "path": session.cwd, "branch": session.branch,
            "archived": session.archived, "created": session.created, "parent": session.parent,
        })
    }

    /// `sessions stop --children-of`: stop every running agent of the
    /// sessions a lead started. As Stop in the window does, it ends the
    /// agent and keeps the conversation, which its next prompt resumes. A
    /// terminal, and an agent a person started by hand in one, are theirs
    /// and are left running. The lead itself is not touched.
    fn sessions_stop(&self, params: Value, sender: Sender<'_>) -> Result<Value, ControlError> {
        let sessions = index::stored().map_err(ControlError::internal)?;
        let lead = resolve_lead(&sessions, &required_string(&params, "childrenOf")?)?;
        let stopping: Vec<String> = sessions
            .iter()
            .filter(|session| session.started_by(&lead.session_id))
            .filter(|session| session.tabs.iter().any(|tab| !tab.is_terminal() && !tab.by_hand() && self.manager.is_running(&session.id, &tab.id)))
            .map(|session| session.id.clone())
            .collect();
        refuse_sender_on(sender, &stopping, "stop these sessions' agents")?;
        let (mut stopped, mut failed, mut workers) = (Vec::new(), Vec::new(), 0);
        for session in sessions.iter().filter(|session| session.started_by(&lead.session_id)) {
            workers += 1;
            for tab in session.tabs.iter().filter(|tab| !tab.is_terminal() && !tab.by_hand()) {
                if !self.manager.is_running(&session.id, &tab.id) {
                    continue;
                }
                let row = json!({"sessionId": session.id, "tabId": tab.id, "title": session.title});
                match self.manager.stop(&session.id, &tab.id) {
                    Ok(()) => stopped.push(row),
                    // One that would not stop does not keep the rest running.
                    Err(error) => failed.push(json!({"sessionId": session.id, "tabId": tab.id, "title": session.title, "error": format!("{error:#}")})),
                }
            }
        }
        Ok(json!({"parent": lead, "workers": workers, "stopped": stopped, "failed": failed}))
    }

    fn sessions_create(&self, params: Value) -> Result<Value, ControlError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Params {
            /// Absent for a quick chat, which has none.
            #[serde(default)]
            project: Option<String>,
            /// A quick chat: no project, a scratch directory of its own.
            #[serde(default)]
            quick: bool,
            /// A folder for a quick chat to run in instead of its scratch directory.
            #[serde(default)]
            cwd: Option<String>,
            /// Absent: the agent this person last chose, or else the first that is installed.
            #[serde(default)]
            agent: String,
            #[serde(default)]
            experimental_codex_stdio: bool,
            /// Required, unless the session starts from an issue.
            #[serde(default)]
            prompt: String,
            /// A tracker issue to work on: its number, key or URL.
            #[serde(default)]
            issue: Option<String>,
            #[serde(default)]
            provider: Option<String>,
            /// The issue's "merge automatically" switch; the project's default when absent.
            #[serde(default)]
            auto_merge: Option<bool>,
            #[serde(default)]
            resolve_conflicts: Option<bool>,
            /// Start from the issue and stop at the code, as before pipelines.
            #[serde(default)]
            no_pipeline: bool,
            #[serde(default)]
            title: Option<String>,
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            use_worktree: bool,
            #[serde(default)]
            on_main: bool,
            #[serde(default)]
            model: String,
            #[serde(default)]
            effort: Option<String>,
            #[serde(default)]
            mode: Option<String>,
            /// A worker: told to end with a report block, and held to it (`worker_report`).
            #[serde(default)]
            report: bool,
            /// `--account`: the agent account the first tab starts on, by id
            /// or label (#980). Absent: the project's default, then the agent's.
            #[serde(default)]
            account: Option<String>,
            /// `--parent`: the session to record as having started this one.
            #[serde(default)]
            parent: Option<String>,
            /// `--no-parent`: record none, whoever asks.
            #[serde(default)]
            no_parent: bool,
            /// Where the command ran, as the CLI found it in its environment.
            #[serde(default)]
            caller: Value,
        }
        let mut p: Params = serde_json::from_value(params)
            .map_err(|e| ControlError::invalid(format!("Invalid session request: {e}")))?;
        if p.agent.trim().is_empty() {
            p.agent = usual_agent(&crate::store::settings::load_arc().preferences, &crate::harness::offered())
                .ok_or_else(|| ControlError::new("agent_unavailable", "No agent is installed on this computer.", Some("Set one up in TerminalX first, then start the session again.".into())))?;
        }
        // Only a switch turned on asks for a run. One turned off is how an app says "do not merge", and a run
        // started for that would push the branch and open a pull request nobody wanted.
        let asks_for_run = p.auto_merge == Some(true) || p.resolve_conflicts == Some(true);
        if p.report && (p.issue.is_some() || asks_for_run) {
            return Err(ControlError::invalid("--report is for a worker that answers the session that started it; a session with a pipeline (--issue, --auto-merge, --resolve-conflicts) reports to its pipeline instead."));
        }
        // A worker is reminded of its report where a turn's end is heard: the terminal engine, as for a pipeline's sessions.
        if p.report && (p.experimental_codex_stdio || !matches!(crate::harness::HarnessId::parse(&p.agent), crate::harness::HarnessId::Claude | crate::harness::HarnessId::Codex)) {
            return Err(ControlError::invalid("--report needs an agent in its own terminal (claude, or codex without --experimental-codex-stdio): no other can be reminded of its report. Start the session without --report; `terminalx sessions report` still reads its reply."));
        }
        // A blank mode is no mode: the tab takes the default launch mode.
        p.mode = crate::store::index::requested_mode(p.mode.take());
        if p.prompt.trim().is_empty() && p.issue.is_none() {
            return Err(ControlError::invalid("--prompt cannot be empty."));
        }
        if p.issue.is_none() && p.provider.is_some() {
            return Err(ControlError::invalid("--provider applies to a session started with --issue."));
        }
        if asks_for_run && (p.no_pipeline || p.on_main || p.quick) {
            return Err(ControlError::invalid("Pipeline switches need a project pipeline and a worktree: they cannot be combined with --no-pipeline, --on-main or --quick."));
        }
        if p.quick {
            if p.project.is_some() || p.name.is_some() || p.use_worktree || p.on_main || p.issue.is_some() {
                return Err(ControlError::invalid("A quick chat has no project, so --project, --name, --worktree, --on-main and --issue do not apply to it."));
            }
        } else {
            if p.project.is_none() {
                return Err(ControlError::invalid("Missing --project. Use --quick for a chat with no project."));
            }
            if p.cwd.is_some() {
                return Err(ControlError::invalid("--cwd is for a quick chat; a project session runs in its project or a worktree of it."));
            }
            validate_control_session_target(p.use_worktree, p.on_main)?;
            if p.name.is_some() && p.on_main {
                return Err(ControlError::invalid("--name requires a new worktree and cannot be used with --on-main."));
            }
        }
        // A session that works for a bot starts sessions that work for it too
        // (PRO-468): recorded as its own, under its access and org, and none
        // while paused. Never allow `--no-parent` or a foreign `--parent` at
        // any access level so spawned sessions cannot drop `botStarted` /
        // `session_org` inheritance.
        let bot_caller = Caller::of(&self.manager, &json!({"caller": p.caller.clone()}));
        if bot_caller.bot.is_some() {
            bot_caller.refuse_while_paused("start sessions")?;
            let own = p.parent.as_deref().map(str::trim).is_none_or(|parent| resolve_session(parent).ok().map(|parent| parent.id) == bot_caller.session);
            if p.no_parent || !own {
                return Err(ControlError::new("forbidden", "A session that works for a bot records itself as the one that started a new session: drop --parent and --no-parent.", None::<String>));
            }
        }
        // Settled before anything is created: a parent nobody knows must not
        // leave a session or a worktree behind. A bot session always records
        // its own kernel-placed session as parent.
        let parent = match bot_caller.session.as_deref() {
            Some(session) => Some(index::ParentRef {
                session_id: session.to_owned(),
                tab_id: match &bot_caller.placed {
                    Some(placed) => placed.tab.clone().filter(|_| placed.session.as_deref() == Some(session)),
                    None => p.caller["tab"].as_str().filter(|_| p.caller["session"].as_str() == Some(session)).map(str::to_owned),
                },
            }),
            None => parent_of_new_session(p.parent.as_deref(), p.no_parent, &p.caller)?,
        };
        let available = crate::harness::offered()
            .into_iter()
            .find(|h| h.id == p.agent)
            .ok_or_else(|| ControlError::invalid(format!("Agent {} is not offered.", p.agent)))?;
        if !available.available {
            return Err(ControlError::new(
                "agent_unavailable",
                format!("{} is not installed or not on PATH.", available.name),
                Some(if available.install_hint.is_empty() { format!("Install it with its setup guide: {}", available.install_url) } else { available.install_hint }),
            ));
        }
        refuse_unapproved_custom_agent(&p.agent)?;
        if let Some(mode) = p.mode.as_deref() {
            if !matches!(
                mode,
                "plan" | "manual" | "auto" | "acceptEdits" | "bypassPermissions"
            ) {
                return Err(ControlError::invalid(format!(
                    "Unknown permission mode {mode}."
                )));
            }
        }
        if p.experimental_codex_stdio && (p.agent != "codex" || p.issue.is_some()) {
            return Err(ControlError::invalid("Experimental stdio requires a new Codex session without Autopilot."));
        }
        // Settled before anything is created, like the parent.
        let account = p.account.as_deref().map(|selector| resolve_account(&p.agent, selector)).transpose()?;
        let mut first_tab = NewTab { transport: if p.experimental_codex_stdio { index::AgentTransport::ExperimentalCodexStdio } else { index::AgentTransport::Pty }, harness: p.agent, model: p.model, effort: p.effort, permission_mode: p.mode };
        // Without the flag, Settings → Experimental → Native Codex decides.
        if !p.experimental_codex_stdio { crate::session_ops::select_non_pty_structured_or_native_codex(&mut first_tab, p.issue.is_some() || p.report); }
        let mut issue = None;
        let entry = match p.project.as_deref() {
            None => {
                // The title a quick chat started from the window gets: the prompt's first line.
                let title = p.title.or_else(|| crate::store::conversation_titles::initial_title(&p.prompt));
                let quick = crate::session_ops::NewQuickChat { section_id: None, title, cwd: p.cwd, tab: Some(first_tab), parent };
                crate::session_ops::create_quick_chat_blocking_on(&*self.sink, quick, account.as_deref()).map_err(ControlError::invalid)?
            }
            Some(selector) => {
                let project = resolve_project(selector)?;
                // The tracker is asked before anything is created: an issue
                // that cannot be read must not leave a worktree behind.
                if let Some(reference) = p.issue.as_deref() {
                    if !cfg!(feature = "desktop") && self.local_lifetime.is_none() {
                        return Err(ControlError::new("unsupported", "This runtime cannot start a local issue session.", Some("Start it from the Issues page, or update TerminalX.".into())));
                    }
                    issue = Some(issue_for_session(&project.path, reference, p.provider.as_deref())?);
                    if issue.as_ref().is_some_and(|issue| issue.reference.provider == "jira") && asks_for_run {
                        return Err(ControlError::invalid(format!("{JIRA_NO_PIPELINE} Drop the pipeline switches.")));
                    }
                }
                if p.auto_merge == Some(true) {
                    let settings = crate::store::projects::issue_pipeline_settings(&project.path).map_err(ControlError::internal)?;
                    crate::issue_pipeline::engine::may_start_merging(&settings, p.issue.is_some(), p.auto_merge, &pipeline_actor(&p.caller)).map_err(pipeline_refusal)?;
                }
                crate::session_ops::create_named_session_blocking_on(
                    &*self.sink,
                    NewSession {
                        parent,
                        section_id: None,
                        project_path: project.path,
                        title: p.title,
                        use_worktree: p.use_worktree,
                        on_main: p.on_main,
                        checkout_branch: None,
                        checkout_pr: None,
                        base_ref: None,
                        worktree_name: None,
                        issue: issue.as_ref().map(|issue| issue.reference.clone()),
                        automation: None,
                        cwd: None,
                        tab: Some(first_tab),
                        orchestrate: false,
                    },
                    p.name.as_deref(),
                    account.as_deref(),
                )
                .map_err(workspace_error)?
            }
        };
        // A session a run's worker starts has the worker's limits, whoever it names as its
        // parent, or none: marked before anything is sent to it (`orchestration::guard`, S-08).
        let mut entry = entry;
        let caller_params = json!({"caller": p.caller});
        if !entry.run_worker() && bot_caller.is_orchestration_worker(&caller_params) {
            entry = index::update_session(&entry.id, |session| {
                session.mark_run_worker();
                Ok(session.clone())
            })
            .map_err(ControlError::internal)?;
        }
        // What was turned off is kept with the session: a later message starts no run by default,
        // and a run a person starts later does not merge or resolve either.
        let turned_off = crate::issue_pipeline::auto_pr::Choice {
            on: p.no_pipeline.then_some(false),
            auto_merge: p.auto_merge.filter(|on| !on),
            resolve_conflicts: p.resolve_conflicts.filter(|on| !on),
        };
        if !turned_off.is_empty() {
            entry = index::update_session(&entry.id, |session| {
                session.auto_pr = session.auto_pr.with(turned_off);
                Ok(session.clone())
            })
            .map_err(ControlError::internal)?;
        }
        let tab = entry
            .tabs
            .first()
            .cloned()
            .ok_or_else(|| ControlError::internal("the new session has no tab"))?;
        // From an issue the prompt is the issue itself, with anything the
        // caller added after it, and the pipeline's brief last.
        let mut prompt = match &issue {
            Some(issue) if p.prompt.trim().is_empty() => issue.prompt.clone(),
            Some(issue) => format!("{}\n\n{}", issue.prompt, p.prompt.trim()),
            None => p.prompt,
        };
        let mut pipeline = Value::Null;
        let mut pipeline_note = Value::Null;
        // The pipeline closes GitHub and Linear issues; a Jira issue's session ends at the code.
        let jira_issue = issue.as_ref().is_some_and(|issue| issue.reference.provider == "jira");
        if jira_issue {
            pipeline_note = json!(JIRA_NO_PIPELINE);
        }
        // A session not started from an issue gets a pipeline only where the project turned a switch on.
        let settings = crate::store::projects::issue_pipeline_settings(&entry.project_path).ok();
        let pipeline_default = settings.as_ref().is_some_and(|settings| settings.enabled && (settings.auto_merge == Some(true) || settings.resolve_conflicts == Some(true) || settings.trial_at_start(false)));
        // The project says which new sessions start in Trial.
        let trial = settings.as_ref().filter(|settings| settings.in_trial()).map(|settings| settings.trial_at_start(issue.is_some()));
        let switches = crate::issue_pipeline::Switches { auto_merge: p.auto_merge, resolve_conflicts: p.resolve_conflicts, trial, fix_checks: None, standby: false, issue_kind: None };
        // A worker hands its result to its lead, not to a pipeline of its own.
        if (issue.is_some() || asks_for_run || pipeline_default) && !p.no_pipeline && !p.report && !jira_issue {
            match self.start_pipeline(&entry.id, &tab.id, switches, issue.as_ref().and_then(|issue| issue.body.as_deref()), &pipeline_actor(&caller_params["caller"])) {
                Ok((started, brief)) => {
                    prompt = format!("{prompt}\n\n{brief}");
                    pipeline = started;
                }
                // The session still starts; it just ends at the code, and says why.
                Err(reason) => pipeline_note = json!(reason),
            }
        }
        let mut report_note = Value::Null;
        if p.report {
            // Recorded before the prompt goes: the turn it starts may end first.
            // The session exists by now, so it still starts if this cannot be
            // written; it is told how to report and just is not reminded, and says so.
            if let Err(error) = crate::worker_report::expect(&entry.id, &tab.id) {
                log::warn!("record that {}/{} owes a report: {error:#}", entry.id, tab.id);
                report_note = json!(format!("The session was told how to report, but TerminalX could not record that it owes one ({error:#}), so it will not be reminded."));
            }
            prompt = format!("{prompt}\n\n{}", crate::worker_report::brief());
        }
        let outcome = self
            .manager
            .send(&entry.id, &tab.id, prompt, Vec::new())
            .map_err(ControlError::internal)?;
        let mut created = json!({"sessionId": entry.id, "tabId": tab.id, "title": entry.title, "kind": entry.kind,
            "worktreeName": entry.worktree_name, "branch": entry.branch, "path": entry.cwd, "parent": entry.parent,
            "session": entry, "outcome": outcome, "pipeline": pipeline, "pipelineNote": pipeline_note});
        // Only a worker's start says so; every other response is word for word what it was.
        if p.report {
            created["report"] = json!(true);
            created["reportNote"] = report_note;
        }
        Ok(created)
    }

    /// The report a tab's last turn ended with (`worker_report`).
    fn sessions_report(&self, params: Value) -> Result<Value, ControlError> {
        if params.get("childrenOf").is_some() {
            return self.sessions_reports(params);
        }
        let target = resolve_target(&required_string(&params, "session")?)?;
        self.load_report_of(&target.session.id, &target.tab.id).map_err(ControlError::internal)
    }

    /// Read the deciding tail turns for a tab's report, falling back to full
    /// `load_events` whenever the bounded window cannot prove exact equivalence
    /// (for example, a giant turn exceeding the tail cap or only status noise
    /// at the end of the log).
    fn load_report_of(&self, session_id: &str, tab_id: &str) -> anyhow::Result<Value> {
        let (tail_events, has_more_older) = self.manager.load_events_recent_turns(session_id, tab_id, 2)?;
        let open = open_turn(&self.manager.wait_view(session_id, tab_id));
        let owed = crate::worker_report::expected(session_id, tab_id)
            && !crate::issue_pipeline::store::is_waited_on(session_id, tab_id);
        let tail_complete = if !has_more_older {
            true
        } else if open.is_some() {
            tail_has_top_level_user_message(&tail_events)
        } else {
            tail_has_complete_deciding_turn(&tail_events)
        };
        if tail_complete {
            let mut report = crate::worker_report::of_tab(&tail_events, open, owed);
            // A `missing` row computes `reminded` from the latest top-level user
            // message; if none appeared inside the truncated tail window, fall
            // back to the full log so `reminded` and `reminderPending` stay exact.
            if !has_more_older || report["status"] != "missing" || tail_has_top_level_user_message(&tail_events) {
                report["sessionId"] = json!(session_id);
                report["tabId"] = json!(tab_id);
                return Ok(report);
            }
        }
        let events = self.manager.load_events(session_id, tab_id)?;
        Ok(self.report_of(session_id, tab_id, &events))
    }

    /// What `tab`'s last turn reported, as `sessions report` returns it.
    fn report_of(&self, session_id: &str, tab_id: &str, events: &[crate::events::AgentEvent]) -> Value {
        // Held to a report, and so reminded of one: asked for it at its start, and no pipeline's tab.
        let owed = crate::worker_report::expected(session_id, tab_id) && !crate::issue_pipeline::store::is_waited_on(session_id, tab_id);
        let mut report = crate::worker_report::of_tab(events, open_turn(&self.manager.wait_view(session_id, tab_id)), owed);
        report["sessionId"] = json!(session_id);
        report["tabId"] = json!(tab_id);
        report
    }

    /// `sessions report --children-of`: one report row for each session a
    /// lead started, the sessions `sessions list --children-of` lists. A row
    /// is read from the worker's own agent, the first it was given, which is
    /// the one `--report` holds to a report. One worker that cannot be read
    /// does not hide the others: its row is `missing` and says why.
    fn sessions_reports(&self, params: Value) -> Result<Value, ControlError> {
        let sessions = index::stored().map_err(ControlError::internal)?;
        let lead = resolve_lead(&sessions, &required_string(&params, "childrenOf")?)?;
        let reports: Vec<Value> = sessions.iter().filter(|session| session.started_by(&lead.session_id)).map(|session| {
            let tab = session.tabs.iter().filter(|tab| !tab.is_terminal()).min_by(|a, b| a.created.cmp(&b.created));
            let mut row = match tab {
                Some(tab) => match self.load_report_of(&session.id, &tab.id) {
                    Ok(report) => report,
                    Err(error) => json!({"status": "missing", "reason": "unreadable", "detail": format!("{error:#}"), "sessionId": session.id, "tabId": tab.id}),
                },
                None => json!({"status": "missing", "reason": "noAgent", "detail": "This session has no agent tab.", "sessionId": session.id, "tabId": null}),
            };
            row["title"] = json!(session.title);
            row
        }).collect();
        Ok(json!({"parent": lead, "reports": reports}))
    }

    fn pipeline_host(&self) -> crate::issue_pipeline::host::LocalHost {
        crate::issue_pipeline::host::LocalHost::new(self.sink.clone(), self.manager.clone())
    }

    /// Start the issue pipeline for a new session: the pipeline and what the
    /// author's first prompt must carry for it, or why there is none.
    fn start_pipeline(&self, session_id: &str, tab_id: &str, switches: crate::issue_pipeline::Switches, issue_body: Option<&str>, actor: &crate::issue_pipeline::SwitchActor) -> Result<(Value, String), String> {
        if !cfg!(feature = "desktop") && self.local_lifetime.is_none() { return Err("Autopilot needs a local desktop owner.".into()); }
        let pipeline = crate::issue_pipeline::engine::start_with_switches(&self.pipeline_host(), session_id, tab_id, switches, issue_body, actor).map_err(|error| format!("{error:#}"))?;
        let session = crate::store::index::get(session_id).ok();
        let require_person = crate::issue_pipeline::prompts::project_requires_person(&pipeline.project_path);
        let brief = crate::issue_pipeline::prompts::author_brief_for_pipeline(&pipeline, session.as_ref(), require_person);
        Ok((json!(pipeline), brief))
    }

    fn pipelines(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::issue_pipeline::{engine, store};
        // A run's worker changes no pipeline, its own or anyone's: each of these can push a
        // branch, merge it, or let a merge through (`orchestration::guard`, S-08). It may still read them.
        let caller = Caller::of(&self.manager, &params);
        if !matches!(command, "pipelines.list" | "pipelines.show") && caller.is_orchestration_worker(&params) {
            return Err(ControlError::new("forbidden", "A worker of an orchestration run does not start, steer or merge a pipeline. Report what is ready; the lead decides what happens to it.", None::<String>));
        }
        if command == "pipelines.start" {
            let target = resolve_target(&required_string(&params, "target")?)?;
            self.manager.accepting_work().map_err(ControlError::internal)?;
            let pipeline = engine::start_existing(&self.pipeline_host(), &target.session.id, &target.tab.id,
                params["autoMerge"].as_bool(), params["resolveConflicts"].as_bool(), params["adoptPr"].as_bool().unwrap_or(false),
                pipeline_actor(&params["caller"])).map_err(pipeline_refusal)?;
            let require_person = crate::issue_pipeline::prompts::project_requires_person(&pipeline.project_path);
            let brief = crate::issue_pipeline::prompts::author_brief_for_pipeline(&pipeline, Some(&target.session), require_person);
            return Ok(json!({"pipeline": pipeline, "authorBrief": brief}));
        }
        if command == "pipelines.list" {
            let mut pipelines = store::list().map_err(ControlError::internal)?;
            if let Some(selector) = optional_string(&params, "project") {
                let project = resolve_project(&selector)?;
                pipelines.retain(|pipeline| pipeline.project_path == project.path);
            }
            return Ok(json!({"pipelines": pipelines}));
        }
        let project = optional_string(&params, "project").map(|selector| resolve_project(&selector)).transpose()?;
        let pipeline = resolve_pipeline(&required_string(&params, "pipeline")?, project.as_ref())?;
        let host = self.pipeline_host();
        let changed = match command {
            "pipelines.show" => Ok(pipeline),
            "pipelines.autoMerge" | "pipelines.resolveConflicts" => {
                let value = params.get("value").and_then(Value::as_bool).ok_or_else(|| ControlError::invalid("Say on or off."))?;
                let actor = pipeline_actor(&params["caller"]);
                if command == "pipelines.autoMerge" { engine::set_auto_merge_by(&host, &pipeline.id, value, actor) }
                else { engine::set_resolve_conflicts_by(&host, &pipeline.id, value, actor) }
            }
            "pipelines.act" => {
                let action: engine::Action = serde_json::from_value(params.get("action").cloned().unwrap_or(Value::Null)).map_err(|_| ControlError::invalid("Unknown pipeline action."))?;
                engine::act_from_agent(&host, &pipeline.id, action, &pipeline_actor(&params["caller"]))
            }
            other => return Err(ControlError::invalid(format!("Unknown control command {other}."))),
        }
        .map_err(pipeline_refusal)?;
        Ok(json!({"pipeline": changed}))
    }

    fn read(&self, params: Value) -> Result<Value, ControlError> {
        let target = resolve_target(&required_string(&params, "target")?)?;
        let since = params.get("since").and_then(Value::as_u64);
        let tail = params
            .get("tail")
            .and_then(Value::as_u64)
            .map(|v| usize::try_from(v).unwrap_or(usize::MAX));
        let events = match (since, tail) {
            (since, Some(count)) => self
                .manager
                .load_events_tail_count(&target.session.id, &target.tab.id, since, count)
                .map_err(ControlError::internal)?,
            (Some(seq), None) => self
                .manager
                .load_events_page_after(&target.session.id, &target.tab.id, Some(seq), None, usize::MAX)
                .map_err(ControlError::internal)?
                .events,
            (None, None) => self
                .manager
                .load_events(&target.session.id, &target.tab.id)
                .map_err(ControlError::internal)?,
        };
        Ok(json!({"sessionId": target.session.id, "tabId": target.tab.id, "events": events}))
    }

    /// For a wait that asked for it (`withReply`): what the agent said when its turn ended, so that the one who waited
    /// need not ask again. Of a turn that failed, the words of the agent or its service for why. `share` tabs answer
    /// the same call.
    fn add_reply(&self, answer: &mut Value, end: WaitEnd, params: &Value, target: &Target, share: usize) {
        const LIMIT: usize = 12_000;
        if params["withReply"] != true || !matches!(end, WaitEnd::Stop | WaitEnd::Stopped | WaitEnd::Recovery(_)) {
            return;
        }
        let Ok((tail_events, has_more_older)) = self.manager.load_events_recent_turns(&target.session.id, &target.tab.id, 2) else { return };
        let failed = matches!(end, WaitEnd::Recovery(_));
        // Why a turn failed stands at its end alone; what it said before may begin further up.
        let enough = if failed {
            tail_events.iter().any(|event| event.subagent.is_none() && matches!(event.payload, crate::events::Payload::TurnCompleted { .. }))
        } else {
            tail_has_complete_deciding_turn(&tail_events)
        };
        let events = if !has_more_older || enough {
            tail_events
        } else {
            let Ok(events) = self.manager.load_events(&target.session.id, &target.tab.id) else { return };
            events
        };
        if failed {
            if let Some(words) = crate::worker_report::why_it_failed(&events) { answer["reply"] = json!(words); }
            return;
        }
        if let Some((reply, more)) = crate::worker_report::last_reply(&events, LIMIT / share.max(1)) {
            answer["reply"] = json!(reply);
            if more {
                answer["replyShortened"] = json!(true);
            }
        }
    }

    fn wait(&self, params: Value) -> Result<Value, ControlError> {
        if params.get("childrenOf").is_some() {
            return self.wait_children(params);
        }
        if params.get("targets").is_some() {
            return self.wait_many(params);
        }
        let target = resolve_target(&required_string(&params, "target")?)?;
        let timeout = params
            .get("timeoutSeconds")
            .and_then(Value::as_u64)
            .unwrap_or(600)
            .min(86_400);
        let deadline = Instant::now() + Duration::from_secs(timeout);
        // It only waits and reads: a runtime that replaces this one answers
        // it afresh, and a handover need not wait for it (#765).
        let _resumable = crate::hooks::resumable();
        loop {
            if self.local_lifetime.as_ref().is_some_and(|lifetime| lifetime.is_stopping()) {
                return Err(ControlError::new("runtime_stopping", "The local runtime is stopping.", None::<String>));
            }
            let wait_gen = self.manager.wait_generation();
            let view = self.manager.wait_view(&target.session.id, &target.tab.id);
            if let Some(end) = wait_end(&view) {
                let mut result = json!({"sessionId": target.session.id, "tabId": target.tab.id, "reason": end.reason(), "status": view.status});
                if let WaitEnd::Recovery(kind) = end {
                    result["recovery"] = json!(kind);
                }
                self.add_reply(&mut result, end, &params, &target, 1);
                return Ok(result);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(
                    json!({"sessionId": target.session.id, "tabId": target.tab.id, "reason": "timeout", "status": view.status}),
                );
            }
            // Wait on the status/event Condvar instead of 50ms busy-polling (P-52).
            let _ = self.manager.wait_for_change(wait_gen, remaining.min(Duration::from_secs(2)));
        }
    }

    /// `wait --children-of` (PRO-328): `wait_many` on the sessions a lead
    /// started, as `sessions list --children-of` finds them (archived ones and
    /// quick chats included). They are found once, when the call begins; a
    /// session the lead starts later is not waited on. A lead with none has
    /// nothing to wait for, which is an answer, not an error.
    fn wait_children(&self, mut params: Value) -> Result<Value, ControlError> {
        let mode = optional_string(&params, "mode").unwrap_or_else(|| "any".into());
        let listed = self.sessions_children(json!({"childrenOf": required_string(&params, "childrenOf")?}))?;
        // A lead whose run is under way waits on the run, not on each worker's turn.
        if let Some(run) = listed["parent"]["sessionId"].as_str().and_then(|lead| crate::orchestration::store::open_for_lead(lead).ok().flatten()).filter(|run| run.state == crate::orchestration::RunState::Running) {
            return self.wait_run(&run.id, &mode, &params);
        }
        let workers: Vec<Value> = listed["sessions"].as_array().into_iter().flatten().map(|session| session["id"].clone()).collect();
        if workers.is_empty() {
            return Ok(json!({"mode": mode, "timedOut": false, "targets": [], "reason": "nothing to wait for: that session started no sessions"}));
        }
        params["targets"] = json!(workers);
        self.wait_many(params)
    }

    /// `wait --children-of` for a lead whose orchestration run is under way
    /// (PRO-278): it returns when the run has something for the lead
    /// (`orchestration::engine::wake`), not each time a worker's turn ends. A
    /// worker's `done` is checked by the app first, and a result that fails a
    /// check goes back to a fresh worker without the lead, so a run costs its
    /// lead about one turn for each piece settled.
    ///
    /// The stored run is what is watched: a worker's or a verifier's turn
    /// ending and the gates finishing each write it. It is brought up to date
    /// from the transcripts now and then as well, for a worker that stopped
    /// on a request nobody answered, which ends no turn.
    fn wait_run(&self, run_id: &str, mode: &str, params: &Value) -> Result<Value, ControlError> {
        use crate::orchestration::{engine, host::ManagerHost, store};
        if !matches!(mode, "any" | "all") {
            return Err(ControlError::invalid(format!("mode takes any or all, not {mode}.")));
        }
        let host = ManagerHost::new(self.sink.clone(), self.manager.clone());
        let timeout = params.get("timeoutSeconds").and_then(Value::as_u64).unwrap_or(600).min(86_400);
        let deadline = Instant::now() + Duration::from_secs(timeout);
        let _resumable = crate::hooks::resumable();
        // What the lead last saw is at least this old: a piece settled since then wakes it at once
        // only through `ready` or the run's end, which a missed change always shows up as.
        let began = engine::refreshed(&host, run_id).map_err(ControlError::of_run)?;
        let mut read = Instant::now();
        let mut cached = began.clone();
        let mut needs_read = false;
        loop {
            if self.local_lifetime.as_ref().is_some_and(|lifetime| lifetime.is_stopping()) {
                return Err(ControlError::new("runtime_stopping", "The local runtime is stopping.", None::<String>));
            }
            let wait_gen = self.manager.wait_generation();
            let now = if read.elapsed() >= Duration::from_secs(5) {
                read = Instant::now();
                cached = engine::refreshed(&host, run_id).map_err(ControlError::of_run)?;
                &cached
            } else if needs_read {
                cached = store::get(run_id).map_err(ControlError::internal)?;
                &cached
            } else {
                &cached
            };
            let remaining = deadline.saturating_duration_since(Instant::now());
            let timed_out = remaining.is_zero();
            if let Some(mut woken) = engine::wake(&began, now, mode == "all").or_else(|| timed_out.then(|| json!({"run": now.id, "state": now.state, "why": [], "ready": [], "pieces": now.pieces.iter().map(|piece| json!({"piece": piece.id, "state": piece.state, "changed": false, "note": piece.note})).collect::<Vec<_>>()}))) {
                woken["mode"] = json!(mode);
                woken["timedOut"] = json!(timed_out && woken["why"].as_array().is_none_or(|why| why.is_empty()));
                // No tab is listed: the run is what was waited on. `runs show` has each worker.
                woken["targets"] = json!([]);
                return Ok(woken);
            }
            let refresh_in = Duration::from_secs(5).saturating_sub(read.elapsed());
            // Park on the SessionManager change Condvar instead of 250ms disk polling (P-52).
            let _ = self.manager.wait_for_change(wait_gen, remaining.min(refresh_in).min(Duration::from_secs(1)));
            needs_read = true;
        }
    }

    /// `wait` on several tabs at once (PRO-271). `any` returns as soon as one
    /// of them has settled, `all` when every one has; either returns at the
    /// timeout with what has not settled marked `timedOut`. A target already
    /// settled when the call begins counts at once, so nothing that ended
    /// between two calls is missed. Every target is listed, with `changed`
    /// on the ones whose state differs from when the call began.
    fn wait_many(&self, params: Value) -> Result<Value, ControlError> {
        let selectors: Vec<String> = params
            .get("targets")
            .and_then(Value::as_array)
            .and_then(|targets| targets.iter().map(|target| target.as_str().map(String::from)).collect())
            .filter(|targets: &Vec<String>| !targets.is_empty())
            .ok_or_else(|| ControlError::invalid("targets takes one or more sessions or tabs."))?;
        let mode = optional_string(&params, "mode").unwrap_or_else(|| "any".into());
        if !matches!(mode.as_str(), "any" | "all") {
            return Err(ControlError::invalid(format!("mode takes any or all, not {mode}.")));
        }
        // A target that names nothing fails the call before any waiting.
        let targets = selectors.iter().map(|selector| resolve_target(selector)).collect::<Result<Vec<_>, _>>()?;
        let timeout = params.get("timeoutSeconds").and_then(Value::as_u64).unwrap_or(600).min(86_400);
        let deadline = Instant::now() + Duration::from_secs(timeout);
        // As for one target: it only waits and reads (#765).
        let _resumable = crate::hooks::resumable();
        let mut began: Option<Vec<Option<WaitEnd>>> = None;
        loop {
            if self.local_lifetime.as_ref().is_some_and(|lifetime| lifetime.is_stopping()) {
                return Err(ControlError::new("runtime_stopping", "The local runtime is stopping.", None::<String>));
            }
            let wait_gen = self.manager.wait_generation();
            let views: Vec<WaitView> = targets.iter().map(|target| self.manager.wait_view(&target.session.id, &target.tab.id)).collect();
            let ends: Vec<Option<WaitEnd>> = views.iter().map(wait_end).collect();
            let began = began.get_or_insert_with(|| ends.clone());
            let settled = ends.iter().flatten().count();
            let done = if mode == "all" { settled == ends.len() } else { settled > 0 };
            let remaining = deadline.saturating_duration_since(Instant::now());
            let timed_out = !done && remaining.is_zero();
            if done || timed_out {
                let listed: Vec<Value> = (0..targets.len())
                    .map(|i| {
                        let state = ends[i].map_or(if timed_out { "timedOut" } else { "running" }, WaitEnd::state);
                        let mut entry = json!({
                            "target": selectors[i], "sessionId": targets[i].session.id, "tabId": targets[i].tab.id,
                            "state": state, "status": views[i].status, "changed": ends[i] != began[i],
                        });
                        if let Some(end) = ends[i] {
                            entry["reason"] = json!(end.reason());
                            if let WaitEnd::Recovery(kind) = end {
                                entry["recovery"] = json!(kind);
                            }
                            self.add_reply(&mut entry, end, &params, &targets[i], targets.len());
                        }
                        entry
                    })
                    .collect();
                return Ok(json!({"mode": mode, "timedOut": timed_out, "targets": listed}));
            }
            // Wait on the status/event Condvar instead of 50ms busy-polling (P-52).
            let _ = self.manager.wait_for_change(wait_gen, remaining.min(Duration::from_secs(2)));
        }
    }

    fn decide_permission(&self, command: &str, params: Value) -> Result<Value, ControlError> {
        let selector = required_string(&params, "request")?;
        let pending = resolve_permission(&self.manager.pending_permissions(), &selector)?;
        let option = if command == "permissions.deny" {
            "deny".to_string()
        } else {
            optional_string(&params, "option").unwrap_or_else(|| "allow".into())
        };
        self.manager
            .respond_permission(
                &pending.session_id,
                &pending.tab_id,
                &pending.request_id,
                &option,
            )
            .map_err(|e| {
                ControlError::new(
                    "request_lapsed",
                    format!("{e:#}"),
                    Some("Refresh permissions list and use a current request id.".into()),
                )
            })?;
        Ok(
            json!({"sessionId": pending.session_id, "tabId": pending.tab_id, "requestId": pending.request_id, "decision": option}),
        )
    }

    /// Each worktree with the sessions that deleting it would delete, by the
    /// rule the delete uses. The main checkout, which cannot be deleted, has
    /// only their count: it holds every session that runs in the project
    /// itself.
    fn worktrees_list(&self, params: Value) -> Result<Value, ControlError> {
        let projects = selected_projects(optional_string(&params, "project"))?;
        let sessions = index::stored().map_err(ControlError::internal)?;
        let mut groups = Vec::new();
        for project in projects {
            let worktrees = crate::workspaces::list(Path::new(&project.path))
                .map_err(ControlError::internal)?;
            let mut listed = Vec::with_capacity(worktrees.len());
            for worktree in worktrees {
                let mut value = serde_json::to_value(&worktree).map_err(ControlError::internal)?;
                match crate::worktree_control::sessions_in(&sessions, &worktree.path) {
                    Ok(held) => {
                        value["sessionCount"] = json!(held.len());
                        if !worktree.is_main {
                            value["sessions"] = json!(crate::worktree_control::summaries(&held, &project.path));
                        }
                    }
                    Err(error) => {
                        value["sessionCount"] = Value::Null;
                        if !worktree.is_main { value["sessions"] = Value::Null; }
                        value["sessionError"] = json!(error);
                    }
                }
                listed.push(value);
            }
            groups.push(json!({"project": project, "worktrees": listed}));
        }
        Ok(json!({"projects": groups}))
    }

    /// `worktrees delete`. Without `--yes`, or with `--dry-run`, it says what
    /// would go and removes nothing. `--sessions` names the sessions the
    /// caller was shown; as with the desktop dialog, nothing is removed
    /// unless they are exactly the ones there (#719).
    ///
    /// An agent never deletes the worktree its own session works in, which
    /// would stop and delete the session working on the call ([`Sender`]).
    fn worktree_delete(&self, params: Value, sender: Sender<'_>) -> Result<Value, ControlError> {
        let confirmed = params.get("confirmed").and_then(Value::as_bool).unwrap_or(false);
        let dry_run = params.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
        if confirmed && dry_run {
            return Err(ControlError::invalid("--dry-run removes nothing; it cannot be combined with --yes."));
        }
        let named = named_session_ids(&params)?;
        let (project, worktree) = resolve_worktree(&params)?;
        if worktree.is_main {
            return Err(ControlError::invalid(
                "A project's main checkout cannot be deleted.",
            ));
        }
        let held_now = || crate::session_ops::sessions_in_workspace(Path::new(&worktree.path)).map_err(ControlError::internal);
        let check_named = |named: &[String], held: &[SessionEntry]| {
            crate::worktree_control::named_sessions(named, held, &project.path).map_err(|error| sessions_changed(error, &worktree.path))
        };
        let refuse_sender = |held: &[SessionEntry]| match sender {
            Sender::Person => Ok(()),
            Sender::Agent(own) if held.iter().any(|session| session.id == own) => Err(ControlError::new(
                "forbidden",
                "An agent cannot delete the worktree its own session works in: that would stop and delete its own session while it is working in it.",
                Some("Leave it to the person, or delete another worktree.".into()),
            )),
            Sender::Agent(_) => Ok(()),
        };
        // A preview removes nothing; anything else is refused before it is even described.
        if !dry_run {
            refuse_sender(&held_now()?)?;
        }
        if !confirmed {
            let held = held_now()?;
            if let Some(named) = &named {
                check_named(named, &held)?;
            }
            let orphans = self.worktree_delete_orphans(&project, &held)?;
            let full_worktree = crate::workspaces::find_by_path(Path::new(&project.path), Path::new(&worktree.path))
                .map_err(ControlError::internal)?
                .ok_or_else(|| ControlError::not_found(format!("No worktree matches {}.", worktree.path)))?;
            let preview = self.worktree_delete_preview(&project, full_worktree, &held).with_orphans(orphans);
            if dry_run {
                return serde_json::to_value(preview).map_err(ControlError::internal);
            }
            let force = if preview.needs_force { ", adding --force only if losing the work listed is intended" } else { "" };
            return Err(ControlError::new(
                "confirmation_required",
                format!("Worktree deletion requires --yes. Nothing was removed.\n{}", preview.describe()),
                Some(format!(
                    "Check what is listed, then repeat with --yes --sessions {} to delete exactly these sessions{force}. --dry-run --json shows the same as JSON.",
                    preview.sessions_flag()
                )),
            ));
        }
        // The removal fences the worktree from its stop to its end, so nothing
        // starts there meanwhile, and no other tab's prompt waits for it
        // (#727). The sessions named with `--sessions` are checked against
        // the worktree again behind that fence, after the stop. A failed stop
        // cannot be discarded by a CLI caller either.
        self.manager.accepting_work().map_err(ControlError::internal)?;
        refuse_sender(&held_now()?)?;
        let expected = match &named {
            Some(named) => Some(check_named(named, &held_now()?)?),
            None => None,
        };
        // A lead's worktree: its run is cleaned up first, while the lead's
        // session and checkout are still there to measure the workers
        // against, so none is left a top-level row without a lead.
        // The same check as every other way of removing a workspace. One
        // that is not clean and merged is removed only with `--force`, which
        // is the CLI's second confirmation. A directory git cannot remove is
        // reported, never deleted directly: the CLI showed nothing of it.
        let force = params.get("force").and_then(Value::as_bool).unwrap_or(false);
        self.worktree_delete_clean_up_runs(&project, &worktree, &held_now()?, force)?;
        let stop = |session: &crate::store::index::SessionEntry| {
            self.manager.stop_session_confirmed(session).map_err(|error| format!("{error:#}"))
        };
        #[cfg(feature = "desktop")]
        let browser_key = crate::browser::control::canonical(&worktree.path);
        let request = crate::session_ops::WorkspaceRemoval {
            project_path: &project.path,
            path: &worktree.path,
            sessions: crate::session_ops::SessionsFate::Delete,
            delete_branch: false,
            // The preview carries no digest to confirm, so `--force` covers
            // whatever git state is there. The sessions are checked when the
            // caller names them with `--sessions`.
            confirmation: if force { crate::session_ops::Confirmation::Forced } else { crate::session_ops::Confirmation::Single },
            expected_sessions: expected.as_deref(),
            direct: crate::git::DirectDelete::Never,
            fetch: crate::landed::Fetch::Fresh,
            guard: None, archive: Some(crate::archive_script::Runner { terminals: self.manager.terminals(), sink: &self.sink, unattended: false }), archive_failure: None, archive_retry: None, archive_started: None,
        };
        let removed = crate::session_ops::remove_workspace_fallible(&*self.sink, &request, &stop).map_err(|error| {
            if error.starts_with(crate::session_ops::NEEDS_CONFIRMATION) {
                ControlError::new("needs_force", error, Some("Nothing was removed. Repeat with --force only if losing this work is intended.".into()))
            } else if error.starts_with(crate::session_ops::SESSIONS_CHANGED) {
                sessions_changed(error, &worktree.path)
            } else if let Some(failure) = crate::archive_script::Failure::from_error(&error) {
                ControlError::new("archive_script_failed", failure.message(), Some("Open the workspace removal dialog to review the log and choose whether to remove anyway.".into()))
            } else {
                ControlError::internal(error)
            }
        })?;
        // Only once the workspace is really gone: a removal that fails keeps it.
        #[cfg(feature = "desktop")]
        if let Some(desktop) = &self.desktop {
            desktop.browser.forget_workspace(&browser_key);
        }
        let (entries, removal, strays) = (removed.sessions, removed.removal, removed.strays);
        let removed = crate::worktree_control::summaries(&entries, &project.path);
        Ok(json!({"deleted": worktree.path, "project": project.path, "removedSessions": removed, "keptBranch": removal.kept_branch, "strayProcesses": strays}))
    }

    /// The workers that deleting the sessions in `held` would leave without
    /// their lead: each worker, in a session outside `held`, of every run a
    /// session in `held` leads. Each says why the run's cleanup would not
    /// remove it, when it would not.
    fn worktree_delete_orphans(&self, project: &Project, held: &[SessionEntry]) -> Result<Vec<crate::worktree_control::Orphan>, ControlError> {
        use crate::orchestration::{host::ManagerHost, merge, store};
        let held_ids: std::collections::BTreeSet<&str> = held.iter().map(|session| session.id.as_str()).collect();
        let runs: Vec<_> = store::list().map_err(ControlError::internal)?.into_iter().filter(|run| held_ids.contains(run.lead.session_id.as_str())).collect();
        if runs.is_empty() {
            return Ok(Vec::new());
        }
        let sessions = index::stored().map_err(ControlError::internal)?;
        let host = ManagerHost::new(self.sink.clone(), self.manager.clone());
        let mut orphans = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for run in runs {
            // What the run's cleanup would do, asked without --yes: it removes nothing then.
            let mut verdicts: std::collections::HashMap<String, (Option<String>, String)> = std::collections::HashMap::new();
            let mut failed = None;
            match merge::cleanup_before_lead_removal(&host, &run.id, false) {
                Err(error) if error.code == "confirmation_required" => {
                    for (list, going) in [("wouldRemove", true), ("wouldRefuse", false)] {
                        for fate in error.details[list].as_array().into_iter().flatten() {
                            let (Some(session), Some(worktree)) = (fate["session"].as_str(), fate["worktree"].as_str()) else { continue };
                            let reason = if going { None } else { Some(fate["reason"].as_str().unwrap_or("The run's cleanup would leave it.").to_string()) };
                            verdicts.insert(session.to_string(), (reason, worktree.to_string()));
                        }
                    }
                }
                Err(error) => failed = Some(format!("The run's cleanup cannot run now: {}", error.message)),
                Ok(_) => {}
            }
            for piece in &run.pieces {
                for (index, attempt) in piece.tries.iter().enumerate() {
                    let Some(worker) = attempt.worker.as_ref() else { continue };
                    if held_ids.contains(worker.session_id.as_str()) || seen.contains(&worker.session_id) {
                        continue;
                    }
                    // Gone already: nothing is left behind.
                    let Some(session) = sessions.iter().find(|session| session.id == worker.session_id) else { continue };
                    seen.push(worker.session_id.clone());
                    let (blocked, worktree) = match verdicts.get(&worker.session_id) {
                        Some((reason, worktree)) => (failed.clone().or_else(|| reason.clone()), Some(worktree.clone())),
                        // No worktree of its own (removed already, sessions kept on purpose, or never one):
                        // the run's cleanup has nothing to remove and does not block the delete, which
                        // leaves the session as it is. Only a cleanup that cannot run blocks.
                        None => (failed.clone(), None),
                    };
                    orphans.push(crate::worktree_control::Orphan {
                        run: run.id.clone(),
                        piece: piece.id.clone(),
                        attempt: index + 1,
                        session: crate::worktree_control::WorktreeSession::of(session, &project.path),
                        worktree,
                        blocked,
                    });
                }
            }
        }
        Ok(orphans)
    }

    /// Before a lead's worktree goes, its runs' workers go: each run is
    /// cleaned up when every worker it would leave can be removed. Otherwise,
    /// or when the cleanup leaves one, nothing more is removed and the
    /// workers that block the delete are named. Without `force`, a lead's
    /// worktree that is not clean and merged is refused here, before any
    /// worker goes: the delete would stop there, and nothing may be removed
    /// by a delete that stops.
    fn worktree_delete_clean_up_runs(&self, project: &Project, worktree: &crate::workspaces::WorkspaceEntry, held: &[SessionEntry], force: bool) -> Result<(), ControlError> {
        use crate::worktree_control::{orphan_listing, orphan_runs, orphans_recovery};
        let orphans = self.worktree_delete_orphans(project, held)?;
        if orphans.is_empty() {
            return Ok(());
        }
        let refuse = |orphans: &[crate::worktree_control::Orphan], cleaned: &[String]| {
            let blocking: Vec<_> = orphans.iter().filter(|orphan| orphan.blocked.is_some()).cloned().collect();
            let blocking = if blocking.is_empty() { orphans.to_vec() } else { blocking };
            let done = if cleaned.is_empty() { String::new() } else { format!(" The cleanup of run {} removed what it could first.", cleaned.join(", ")) };
            let mut error = ControlError::new(
                "workers_would_be_orphaned",
                format!(
                    "Worktree {} holds the lead of run {}. Deleting it would leave {} without a lead, so nothing of this worktree was removed.{done}\n{}",
                    worktree.name,
                    orphan_runs(orphans).join(", "),
                    if blocking.len() == 1 { "this worker".to_string() } else { format!("these {} workers", blocking.len()) },
                    orphan_listing(&blocking),
                ),
                Some(orphans_recovery(&blocking, &worktree.name)),
            );
            error.details = Some(json!({"orphans": blocking}));
            error
        };
        if orphans.iter().any(|orphan| orphan.blocked.is_some()) {
            return Err(refuse(&orphans, &[]));
        }
        if !force {
            let canonical = |path: &str| crate::paths::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
            let landed = crate::landed::check(&canonical(&project.path), &canonical(&worktree.path), crate::landed::Fetch::Fresh);
            if !landed.loses_nothing() {
                let losses = if landed.losses.is_empty() { "It is not known to be clean and merged.".to_string() } else { landed.losses.join("\n") };
                return Err(ControlError::new(
                    "needs_force",
                    format!(
                        "{}. Worktree {} holds the lead of run {}, and is not clean and merged, so nothing was removed, its workers included.\n{losses}",
                        crate::session_ops::NEEDS_CONFIRMATION,
                        worktree.name,
                        orphan_runs(&orphans).join(", "),
                    ),
                    Some("Nothing was removed. Repeat with --force only if losing this work is intended; the run's cleanup then removes its workers first.".into()),
                ));
            }
        }
        let host = crate::orchestration::host::ManagerHost::new(self.sink.clone(), self.manager.clone());
        let mut cleaned = Vec::new();
        for run in orphan_runs(&orphans) {
            crate::orchestration::merge::cleanup_before_lead_removal(&host, &run, true).map_err(ControlError::of_run)?;
            cleaned.push(run);
        }
        // What the cleanup could not remove after all (a worker that wrote
        // something in its last moment) still blocks the delete.
        let left: Vec<_> = self.worktree_delete_orphans(project, held)?.into_iter().filter(|orphan| !orphan.keeps_session()).collect();
        if !left.is_empty() {
            return Err(refuse(&left, &cleaned));
        }
        Ok(())
    }

    /// What deleting `worktree` would do: the sessions it holds, with what
    /// each still runs, and its git state checked as the delete checks it.
    fn worktree_delete_preview(&self, project: &Project, worktree: crate::workspaces::Workspace, held: &[SessionEntry]) -> crate::worktree_control::DeletePreview {
        let canonical = |path: &str| crate::paths::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        let landed = crate::landed::check(&canonical(&project.path), &canonical(&worktree.path), crate::landed::Fetch::Fresh);
        let terminals = self.manager.terminals();
        let sessions = held
            .iter()
            .map(|session| {
                let mut named = crate::worktree_control::WorktreeSession::of(session, &project.path);
                named.running_tabs = session
                    .tabs
                    .iter()
                    .filter(|tab| self.manager.is_running(&session.id, &tab.id) || terminals.is_running(&tab.pane_id()))
                    .map(|tab| crate::worktree_control::RunningTab { id: tab.id.clone(), harness: tab.harness.clone(), title: tab.title.clone() })
                    .collect();
                named.running_shells = terminals.session_pane_ids(&session.id, &[]).iter().filter(|pane| terminals.is_running(pane)).count();
                named
            })
            .collect();
        crate::worktree_control::DeletePreview::new(&project.path, worktree, sessions, landed)
    }

    fn issues_list(&self, params: Value) -> Result<Value, ControlError> {
        let project = resolve_project(&required_string(&params, "project")?)?;
        let provider = optional_string(&params, "provider").unwrap_or_else(|| "github".into());
        let filter = crate::issues::IssueFilter {
            assigned_to_me: params
                .get("assignedToMe")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            team_id: optional_string(&params, "team"),
            search: optional_string(&params, "search"),
            // As this command always listed them: GitHub's newest first, Linear's recently updated first.
            sort: (provider == "github").then(|| "created".into()),
            ..Default::default()
        };
        let issues = match provider.as_str() {
            "github" => crate::issues::github_list(Path::new(&project.path), &filter),
            "linear" => {
                let key = crate::linear_oauth::active_auth_header()
                    .ok()
                    .flatten()
                    .ok_or_else(|| {
                        ControlError::new(
                            "integration_unavailable",
                            "Linear is not connected.",
                            Some(LINEAR_INTEGRATION_RECOVERY.into()),
                        )
                    })?;
                crate::issues::linear_list(&key, &filter)
            }
            // The Jira project is named where Linear's team is.
            "jira" => {
                let project_key = filter.team_id.clone().ok_or_else(|| ControlError::invalid("A Jira list needs the project's key: pass --team with it, such as --team ENG."))?;
                let creds = jira_connection()?;
                crate::issues::jira::jira_list_with(&creds, &project_key, &filter)
            }
            other => {
                return Err(ControlError::invalid(format!(
                    "Unknown issue provider {other}."
                )))
            }
        }
        .map_err(ControlError::internal)?;
        Ok(json!({"project": project, "provider": provider, "issues": issues}))
    }

}

/// `machine.*` a run's worker may not ask for (`orchestration::guard`): it
/// pairs or forgets no machine, and starts no session on one. A session it
/// starts here is marked a worker as it is made; one on a machine cannot be.
const LIMITED_MACHINE_ACTIONS: [&str; 3] = ["add", "remove", "sessions.create"];

fn refuse_limited_machine_caller(caller: &Caller, action: &str, params: &Value) -> Result<(), ControlError> {
    if !LIMITED_MACHINE_ACTIONS.contains(&action) {
        return Ok(());
    }
    if caller.is_orchestration_worker(params) {
        return Err(ControlError::new(
            "forbidden",
            "A worker of an orchestration run does not pair machines or start sessions on them. Report what the piece needs; the lead decides.",
            None::<String>,
        ));
    }
    Ok(())
}

fn issue_operation(questions: Option<&crate::issue_control::Ask>, command: &str, params: Value) -> Result<Value, ControlError> {
        use crate::issue_control::{authorize, run, Caller, Live, Subject, Write};
        use crate::issue_ops::{Provider, Target};
        let action = command.trim_start_matches("issues.");
        let caller = Caller::of(&params);
        let named = optional_string(&params, "provider");
        let reference = optional_string(&params, "issue");
        let (provider, id) = match &reference {
            Some(reference) => {
                let (provider, id) = crate::issues::parse_issue_reference(reference, named.as_deref()).map_err(ControlError::invalid)?;
                (provider, Some(id))
            }
            None if action == "create" => match named.as_deref() {
                Some("linear") => ("linear", None),
                Some("jira") => ("jira", None),
                _ => ("github", None),
            },
            None => return Err(ControlError::invalid("Missing issue.")),
        };
        let project = issue_project(&params, &caller)?;
        if let Some(reference) = &reference {
            refuse_other_repository(&project.path, reference)?;
        }
        let kind = match provider {
            "linear" => Provider::Linear,
            "jira" => Provider::Jira,
            _ => Provider::Github,
        };
        let target = Target::resolve(Path::new(&project.path), kind).map_err(crate::issue_control::op_error)?;
        // Shown in the question as the caller's claim, never trusted.
        let session = caller.session.as_deref().and_then(|session| resolve_session(session).ok());
        let gate = |write: &Write, subject: &str, _issue_repo: Option<&str>| {
            let subject = Subject {
                issue: subject,
                provider,
                project_name: &project.name,
                session_title: session.as_ref().map(|s| s.title.as_str()),
                session_id: session.as_ref().map(|s| s.id.as_str()),
            };
            authorize(write, &subject, questions)
        };
        run(action, &params, id.as_deref(), &Live(target), &gate)
}

/// The project an issue command is for: the one named, else the one of the
/// session it runs in, else the one holding its working directory. A new
/// issue's project is always named.
fn issue_project(params: &Value, caller: &crate::issue_control::Caller) -> Result<Project, ControlError> {
    if let Some(selector) = optional_string(params, "project") {
        return resolve_project(&selector);
    }
    let (projects, _) = projects::list().map_err(ControlError::internal)?;
    let own = |path: &str| projects.iter().find(|project| project.path == path).cloned();
    if let Some(session) = caller.session.as_deref().and_then(|session| resolve_session(session).ok()) {
        if let Some(project) = own(&session.project_path) {
            return Ok(project);
        }
    }
    if let Some(cwd) = caller.cwd.as_deref() {
        let here = canonical_or_original(cwd);
        // A worktree lives outside its project's folder: its sessions say whose it is.
        let sessions = index::stored().map_err(ControlError::internal)?;
        let mut best: Option<(usize, Project)> = None;
        let candidates = projects.iter().map(|project| (project.path.clone(), project.clone()))
            .chain(sessions.iter().filter(|session| !session.worktree_removed).filter_map(|session| own(&session.project_path).map(|project| (canonical_or_original(&session.cwd), project))));
        for (path, project) in candidates {
            if Path::new(&here).starts_with(&path) && best.as_ref().is_none_or(|(length, _)| path.len() > *length) {
                best = Some((path.len(), project));
            }
        }
        if let Some((_, project)) = best {
            return Ok(project);
        }
    }
    Err(ControlError::invalid("Could not tell which project the issue belongs to. Pass --project."))
}

/// A GitHub URL names its repository; the issue is read from the project's
/// own, so a URL into another one would act on this repository's issue of
/// the same number.
fn refuse_other_repository(project_path: &str, reference: &str) -> Result<(), ControlError> {
    let Some(named) = crate::issues::github_issue_url_repo(reference) else { return Ok(()) };
    let own = crate::issues::github_repo(Path::new(project_path));
    if own.as_deref().is_some_and(|own| own.eq_ignore_ascii_case(&named)) {
        return Ok(());
    }
    Err(ControlError::invalid(format!(
        "That issue is in {named}, and this project is {}. Pass --project with a project of that repository.",
        own.as_deref().unwrap_or("not a GitHub repository")
    )))
}

#[derive(Clone)]
struct Target {
    session: SessionEntry,
    tab: TabEntry,
}

#[cfg(feature = "desktop")]
fn computer_error(error: crate::computer::ComputerError) -> ControlError {
    let recovery = error.recovery();
    ControlError::new(&error.code, error.message, Some(recovery))
}

/// What `--issue` adds to a new session: the reference it carries and the
/// prompt it starts with.
struct IssueStart {
    reference: crate::store::index::IssueRef,
    prompt: String,
    /// The issue's own text, for a cloud workspace's reviewer.
    body: Option<String>,
}

/// `terminalx sessions create --project cloud:… --issue …`: the issue is read
/// here, with the reader's own `gh` or Linear key, before the window hears of
/// the command. The window gets the issue, its text and the prompt, and
/// starts the session in one of the project's workspaces, where the runtime
/// carries it on. A request without `--issue` goes on word for word.
#[cfg(feature = "desktop")]
fn cloud_issue_start(mut params: Value) -> Result<Value, ControlError> {
    let Some(reference) = optional_string(&params, "issue") else { return Ok(params) };
    let project = required_string(&params, "project")?;
    if crate::issues::cloud_project_repo(Path::new(&project)).is_none() {
        return Err(ControlError::invalid("Only a cloud project with a GitHub repository has issues to start from."));
    }
    let issue = issue_for_session(&project, &reference, optional_string(&params, "provider").as_deref())?;
    // A cloud workspace carries an issue on into its pipeline, which a Jira issue never enters.
    if issue.reference.provider == "jira" {
        return Err(ControlError::invalid("A Jira issue starts a session on this computer only. Start it from a local project."));
    }
    // From an issue the prompt is the issue itself, with anything the caller added after it.
    let extra = optional_string(&params, "prompt").unwrap_or_default();
    let prompt = if extra.trim().is_empty() { issue.prompt } else { format!("{}\n\n{}", issue.prompt, extra.trim()) };
    params["prompt"] = json!(prompt);
    params["issue"] = json!(issue.reference);
    params["issueBody"] = json!(issue.body);
    Ok(params)
}

#[cfg(not(feature = "desktop"))]
fn cloud_issue_start(params: Value) -> Result<Value, ControlError> {
    Ok(params)
}

fn issue_for_session(project_path: &str, reference: &str, provider: Option<&str>) -> Result<IssueStart, ControlError> {
    let (provider, id) = crate::issues::parse_issue_reference(reference, provider).map_err(ControlError::invalid)?;
    // A URL names its repository. The issue is read from the project's own,
    // so a URL into another one would silently become this project's issue of
    // the same number, and the pull request would close that one.
    if let Some(named) = crate::issues::github_issue_url_repo(reference) {
        let own = crate::issues::github_repo(Path::new(project_path));
        if !own.as_deref().is_some_and(|own| own.eq_ignore_ascii_case(&named)) {
            return Err(ControlError::invalid(format!(
                "That issue is in {named}, and this project is {}. Start it from a project of that repository.",
                own.as_deref().unwrap_or("not a GitHub repository")
            )));
        }
    }
    let issue = if provider == "linear" {
        let key = crate::linear_oauth::active_auth_header().ok().flatten().ok_or_else(|| {
            ControlError::new("integration_unavailable", "Linear is not connected.", Some(LINEAR_INTEGRATION_RECOVERY.into()))
        })?;
        crate::issues::linear_details(&key, &id)
    } else if provider == "jira" {
        crate::issues::jira::jira_details_with(&jira_connection()?, &id)
    } else {
        crate::issues::github_details(Path::new(project_path), &id)
    }
    .map_err(|error| ControlError::new("issue_unavailable", format!("{reference} could not be read: {error:#}"), Some("Check the issue and its integration in the Issues page, then retry. If this runtime cannot serve issue starts, start it from the Issues page or update TerminalX.".into())))?;
    Ok(IssueStart {
        prompt: crate::issue_pipeline::prompts::issue_prompt(&issue),
        body: issue.body.clone(),
        reference: crate::store::index::IssueRef { provider: issue.provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url },
    })
}

/// Who a CLI or MCP request says it is from. Attribution only: it grants no
/// authority to merge, or to turn automatic merge on.
fn pipeline_actor(caller: &Value) -> crate::issue_pipeline::SwitchActor {
    crate::issue_pipeline::SwitchActor::Cli {
        session_id: caller["session"].as_str().map(str::to_owned),
        tab_id: caller["tab"].as_str().map(str::to_owned),
    }
}

/// What only a person may ask for is forbidden, not a failure to retry.
fn pipeline_refusal(error: anyhow::Error) -> ControlError {
    if error.is::<crate::issue_pipeline::engine::Refused>() { ControlError::new("forbidden", format!("{error}"), None::<String>) } else { ControlError::internal(error) }
}

/// A pipeline by its id (or the start of it), by its issue (`#433`,
/// `ENG-42`), or by the session working on it. An issue worked on more than
/// once names its newest pipeline. Two projects can each have an issue #12:
/// then the number alone names neither, and `project` has to say which.
fn resolve_pipeline(selector: &str, project: Option<&Project>) -> Result<crate::issue_pipeline::Pipeline, ControlError> {
    let mut pipelines = crate::issue_pipeline::store::list().map_err(ControlError::internal)?;
    if let Some(project) = project {
        pipelines.retain(|pipeline| pipeline.project_path == project.path);
    }
    if let Some(exact) = pipelines.iter().find(|pipeline| pipeline.id == selector) {
        return Ok(exact.clone());
    }
    // `#433` starts a comment in most shells, so the bare number names it too.
    let named = selector.trim_start_matches('#');
    let by_issue: Vec<&crate::issue_pipeline::Pipeline> = pipelines.iter().filter(|pipeline| pipeline.issue.as_ref().is_some_and(|issue| issue.identifier.trim_start_matches('#').eq_ignore_ascii_case(named) || issue.url == selector)).collect();
    let projects: std::collections::BTreeSet<&str> = by_issue.iter().map(|pipeline| pipeline.project_path.as_str()).collect();
    if projects.len() > 1 {
        return Err(ControlError::new(
            "ambiguous_selector",
            format!("More than one project has a pipeline for {selector}."),
            Some("Add --project, or use the pipeline's id from `terminalx pipelines list`.".into()),
        ));
    }
    if let Some(newest) = by_issue.last() {
        return Ok((*newest).clone());
    }
    let partial: Vec<_> = pipelines.into_iter().filter(|pipeline| pipeline.id.starts_with(selector) || pipeline.author.session_id.starts_with(selector)).collect();
    unique(partial, "pipeline", selector)
}

fn resolve_project(selector: &str) -> Result<Project, ControlError> {
    let (projects, _) = projects::list().map_err(ControlError::internal)?;
    let canonical = Path::new(selector)
        .exists()
        .then(|| canonical_or_original(selector));
    let exact: Vec<Project> = projects
        .iter()
        .filter(|project| {
            project.path == selector
                || project.name == selector
                || canonical.as_deref() == Some(project.path.as_str())
        })
        .cloned()
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    }
    let partial: Vec<Project> = projects
        .into_iter()
        .filter(|project| project.name.contains(selector))
        .collect();
    unique(partial, "project", selector)
}

/// [`resolve_project`] for a command that changes what it names: a project
/// matched only by part of its name is refused, so `remove api` cannot take
/// out `api-gateway`.
fn resolve_project_exactly(selector: &str) -> Result<Project, ControlError> {
    let project = resolve_project(selector)?;
    let canonical = Path::new(selector).exists().then(|| canonical_or_original(selector));
    if project.path == selector || project.name == selector || canonical.as_deref() == Some(project.path.as_str()) {
        return Ok(project);
    }
    Err(ControlError::new(
        "ambiguous_selector",
        format!("{selector} only matches part of the name of project {}.", project.name),
        Some(format!("Name the project by its full name ({}) or its path.", project.name)),
    ))
}

/// A folder `projects.add` would not take, with the code the CLI reports.
fn project_refusal(error: anyhow::Error) -> ControlError {
    use projects::Refusal;
    let message = format!("{error:#}");
    match error.downcast_ref::<Refusal>() {
        Some(Refusal::Missing(_)) => ControlError::new("not_found", message, Some("Check the path; create the folder or clone the repository first.".into())),
        Some(Refusal::NotADirectory(_)) => ControlError::new("not_a_directory", message, Some("Name the folder the project lives in, not a file inside it.".into())),
        Some(Refusal::AlreadyAdded(path)) => ControlError::new("already_added", message, Some(format!("Nothing was changed. Use it as it is: terminalx sessions create --project {path} ..."))),
        Some(Refusal::Mirror) => ControlError::new("invalid_project", message, None),
        None => ControlError::new("invalid_project", message, None),
    }
}

fn selected_projects(selector: Option<String>) -> Result<Vec<Project>, ControlError> {
    match selector {
        Some(selector) => Ok(vec![resolve_project(&selector)?]),
        None => Ok(projects::list().map_err(ControlError::internal)?.0),
    }
}

pub(crate) fn resolve_session(selector: &str) -> Result<SessionEntry, ControlError> {
    let sessions = index::stored().map_err(ControlError::internal)?;
    let mut exact = sessions.iter().filter(|session| session.id == selector);
    let session = match (exact.next(), exact.next()) {
        (Some(session), None) => session,
        _ => unique(sessions.iter().filter(|session| session.id.starts_with(selector)).collect(), "session", selector)?,
    };
    sessions.whole(session).map_err(ControlError::internal)
}

fn validate_control_session_target(use_worktree: bool, on_main: bool) -> Result<(), ControlError> {
    if use_worktree && on_main {
        return Err(ControlError::invalid(
            "useWorktree and onMain are mutually exclusive.",
        ));
    }
    if !use_worktree && !on_main {
        return Err(ControlError::invalid(
            "Skipping a worktree requires onMain to be explicitly true.",
        ));
    }
    Ok(())
}

/// The agent account `selector` names for `agent` (#980): its id, or its
/// label, ignoring case. A label two accounts share names neither; an agent
/// without accounts has none to choose. Only ids and labels are answered,
/// never a token.
pub(crate) fn resolve_account(agent: &str, selector: &str) -> Result<String, ControlError> {
    let selector = selector.trim();
    if selector.is_empty() {
        return Err(ControlError::invalid("--account cannot be empty."));
    }
    let Some(_) = crate::agent_keys::Agent::of(agent) else {
        return Err(ControlError::invalid(format!("{agent} has no accounts to choose from; leave out --account.")));
    };
    let view = crate::agent_accounts::list(agent).map_err(ControlError::internal)?;
    if let Some(account) = view.accounts.iter().find(|account| account.id == selector) {
        return Ok(account.id.clone());
    }
    let named: Vec<_> = view.accounts.iter().filter(|account| account.label.to_lowercase() == selector.to_lowercase()).collect();
    let listed = || view.accounts.iter().map(|account| format!("{} ({})", account.id, account.label)).collect::<Vec<_>>().join(", ");
    match named.as_slice() {
        [account] => Ok(account.id.clone()),
        [] => Err(ControlError::invalid(format!("No {agent} account is called {selector}. Its accounts: {}.", listed()))),
        _ => Err(ControlError::invalid(format!("More than one {agent} account is called {selector}; name it by id: {}.", listed()))),
    }
}

/// Who a new session is recorded as started by (PRO-270). `--no-parent`
/// records nobody and `--parent` the session it names, which must exist.
/// Otherwise it is the session the command ran in, when the app knows it:
/// that is only what the command's environment says, which is enough for a
/// record that grants nothing, and a session the app does not know (the
/// environment of one since deleted) is simply not recorded.
impl ControlService {
    /// The window's process as this runtime recognises it (pid, start time).
    fn window_process(&self, lifetime: &crate::local_runtime::Lifetime) -> Option<(i32, u64)> {
        #[cfg(unix)]
        let window = lifetime.window.window_process();
        #[cfg(not(unix))]
        let window = { let _ = lifetime; None };
        #[cfg(test)]
        let window = TEST_WINDOW_PROCESS.with(std::cell::Cell::get).or(window);
        window
    }

    /// The process that proved, with the window's key, that it is the window
    /// registering (`consent::verify_window_for`). Only a Mac runtime pins a
    /// key the control service checks (`current_window`).
    #[cfg(unix)]
    fn prove_window(&self, params: &mut Value, window: &crate::serve_cli::consent::Window) -> Result<i32, ControlError> {
        let run = self.endpoint.socket.parent().ok_or_else(|| ControlError::internal("the control socket has no directory"))?;
        crate::serve_cli::consent::verify_window_for(run, params, window)
    }

    #[cfg(not(unix))]
    fn prove_window(&self, _params: &mut Value, _window: &crate::serve_cli::consent::Window) -> Result<i32, ControlError> {
        Err(ControlError::new("pairing_unavailable", "This runtime cannot check the window's proof.", None::<String>))
    }

    /// Whether process `pid`, registering as the window, may be taken for it:
    /// not in any of this runtime's panes, nor under this runtime's process.
    #[cfg(unix)]
    fn may_be_the_window(&self, pid: i32) -> bool {
        // SAFETY: getpid has no preconditions.
        let runtime = unsafe { libc::getpid() };
        pid != runtime && !crate::serve_cli::consent::descends_from(pid, runtime) && matches!(self.manager.session_of_process(pid), Ok(None))
    }

    /// Gate `runtime.handover.plan`, `runtime.handover`, `runtime.stopAll`,
    /// `runtime.stopAllIfIdle`, and `lifetime.command` (`runtime.attach`/`detach`)
    /// behind owner/window consent (S-02). Unconditionally refuses any caller
    /// originating from a scoped tab token, an agent pane, a bot, or a child /
    /// descendant process of `terminalx-serve`.
    fn refuse_runtime_lifecycle(
        &self,
        lifetime: &crate::local_runtime::Lifetime,
        command: &str,
        params: &mut Value,
    ) -> Result<(), ControlError> {
        if crate::hooks::caller_capability().is_some() {
            return Err(ControlError::new(
                "forbidden",
                format!("An agent tab cannot invoke {command}."),
                Some("Only the TerminalX desktop window or the owner in their own terminal may manage runtime lifecycle.".into()),
            ));
        }
        #[cfg(unix)]
        {
            use crate::serve_cli::consent;
            let witnessed = params.get(consent::PARAM).is_some();
            let window = current_window();
            let verify_consent = |params: &mut Value| -> Result<(), ControlError> {
                let run = self
                    .endpoint
                    .socket
                    .parent()
                    .ok_or_else(|| ControlError::internal("the control socket has no directory"))?;
                consent::verify_for(run, params, &window)
            };
            let pid = match crate::hooks::caller() {
                crate::hooks::Peer::InProcess => {
                    if witnessed {
                        verify_consent(params)?;
                    }
                    return Ok(());
                }
                crate::hooks::Peer::Unreadable => return Err(gone()),
                crate::hooks::Peer::Pid(pid) => pid,
            };
            if !consent::alive(pid) {
                return Err(gone());
            }
            // SAFETY: getpid has no preconditions.
            let runtime = unsafe { libc::getpid() };
            let authorized_update_helper = matches!(
                command,
                "runtime.handover.plan" | "runtime.handover" | "runtime.stopAll" | "runtime.stopAllIfIdle"
            ) && crate::remote::machine_update::is_active_helper(pid);
            if !authorized_update_helper
                && (pid == runtime
                    || consent::descends_from(pid, runtime)
                    || consent::judge(pid, runtime, &consent::runtime_terminals(runtime)).is_some())
            {
                return Err(ControlError::new(
                    "forbidden",
                    format!("Only the owner or TerminalX window may invoke {command}; processes started by this runtime are refused."),
                    Some("Run runtime updates or restarts from the TerminalX window or your own terminal.".into()),
                ));
            }
            match self.manager.session_of_process(pid) {
                Ok(Some(_)) => {
                    return Err(ControlError::new(
                        "forbidden",
                        format!("A process running inside a TerminalX pane cannot invoke {command}."),
                        Some("Run runtime updates or restarts from the TerminalX window or your own terminal.".into()),
                    ));
                }
                Err(error) => {
                    log::warn!("refused {command} from process {pid}: could not place caller ({error:#})");
                    return Err(ControlError::new(
                        "person_required",
                        format!("TerminalX could not verify the caller for {command}."),
                        Some("Try again from the TerminalX window or your own terminal.".into()),
                    ));
                }
                Ok(None) => {}
            }
            // Reuse already-checked non-pane placement without re-walking the process tree (P-58).
            if crate::bots::containment_active() {
                if let Some(claimed_id) = params["caller"]["session"].as_str() {
                    if let Ok(entry) = index::get(claimed_id) {
                        if crate::bots::chat::acting_bot(&entry).is_some() {
                            return Err(ControlError::new(
                                "forbidden",
                                format!("A bot, and a session a bot started, does not invoke {command}. Only your owner does, in TerminalX."),
                                Some("Tell your owner what you need and why; do not try another way.".into()),
                            ));
                        }
                    }
                }
            }
            if witnessed {
                verify_consent(params)?;
                return Ok(());
            }
            let known_window = self.window_process(lifetime);
            if is_the_window(known_window, pid) || own_terminal(pid) {
                return Ok(());
            }
            // Desktop runtime without a terminal: if another live window is already
            // recognised, refuse an unrecognised detached caller.
            if let Some((win_pid, _)) = known_window {
                if consent::alive(win_pid) {
                    return Err(ControlError::new(
                        "person_required",
                        format!("Only the attached TerminalX window or a person's terminal may invoke {command}."),
                        Some("Use the TerminalX window or run this from your own terminal.".into()),
                    ));
                }
            }
            if crate::bots::containment_active() && !matches!(command, "runtime.attach" | "runtime.detach") {
                return Err(ControlError::new(
                    "person_required",
                    format!("While Bots is on, {command} requires the recognised TerminalX window, a person's terminal, or verified owner consent."),
                    Some("Use the TerminalX window or run this from your own terminal.".into()),
                ));
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let _ = (lifetime, command, params);
            Ok(())
        }
    }
}

/// What an unpinned desktop runtime's registration says (`consent::Window::unpinned`).
const UNPINNED: &str = "This TerminalX runtime was started without the window's key, as Keychain could not be read then. While Bots is on it tells your commands from a bot's by where they come from alone, as on Linux, and cannot take the window's proof.";

/// The window this runtime was launched for (`consent::Window`): fixed for
/// the process's life, and kept across a handover, which execs in the same
/// environment.
fn current_window() -> crate::serve_cli::consent::Window {
    #[cfg(test)]
    if let Some(seed) = TEST_WINDOW_KEY.with(std::cell::Cell::get) {
        return crate::serve_cli::consent::window_for_test(&seed);
    }
    #[cfg(test)]
    if TEST_WINDOW_UNPINNED.with(std::cell::Cell::get) {
        return crate::serve_cli::consent::Window::Unrecognisable;
    }
    #[cfg(unix)]
    return crate::serve_cli::consent::Window::current();
    #[cfg(not(unix))]
    crate::serve_cli::consent::Window::Headless
}

/// Whether the kernel's sender `pid` is the window's process (pid and start time).
#[cfg(unix)]
fn is_the_window(window: Option<(i32, u64)>, pid: i32) -> bool {
    window.is_some_and(|(window, started)| window == pid && crate::serve_cli::consent::started_at(pid) == Some(started))
}

/// The refusal of a call only the window makes, from any other process.
#[cfg(unix)]
fn window_only(what: &str) -> ControlError {
    ControlError::new(
        "person_required",
        format!("While Bots is on, only the TerminalX window may {what} through the runtime directly, and this call came from another process."),
        Some(format!("Use the `terminalx` commands, or TerminalX itself. If this is TerminalX, it could not prove it is the window: {} Then choose Try again where TerminalX says it could not prove it is this runtime's window.", crate::serve_cli::consent::KEYCHAIN_DENIED_SHORT)),
    )
}

/// While Bots is on, a paired phone's or a share's call (`runtime.mobile.*`,
/// `runtime.sharing.*`) comes from the window, which relays them, or from the
/// runtime itself (PRO-489). Their actor is in their parameters, so any other
/// holder of the control token could otherwise answer permissions or send as
/// a phone. Where the window proves itself (`keyed`) nothing else passes;
/// elsewhere (Linux, a headless runtime, a Mac runtime launched unpinned) a
/// caller is placed as for session writes: never from a bot's session, nor
/// from a process in no pane with no terminal of its own.
fn refuse_unless_the_window(manager: &SessionManager, window: Option<(i32, u64)>, keyed: bool) -> Result<(), ControlError> {
    if !crate::bots::containment_active() {
        return Ok(());
    }
    refuse_unless_window_or_person(manager, window, keyed, None, "act for a paired phone or a share")
}

/// While Bots is on, a `runtime.session.*` or `runtime.pty.*` call that is
/// not a read ([`runtime_read`]) is the window's: its process, by pid and
/// start time (`window`), passes at once, every keystroke included. Where
/// the window proves itself (`keyed`: its key is pinned, and only a
/// registrant that proved it is recognised) no other process passes
/// (PRO-489). Elsewhere any other caller is placed, every time: it passes
/// only from a session no bot works for, or with no session but a terminal
/// of the person's own. Refused from a bot's session or one a bot started,
/// when the caller is gone, and when it could not be placed. With Bots off
/// nothing is looked at.
fn refuse_bot_runtime_call(manager: &SessionManager, command: &str, params: &Value, window: Option<(i32, u64)>, keyed: bool) -> Result<(), ControlError> {
    if !crate::bots::containment_active() {
        return Ok(());
    }
    // A caller in a bot's session reads its own bot's work list here and no other, as `terminalx bots items` does;
    // `needsYou` holds every bot's questions, so it is the window's.
    if command == "runtime.session.bots" && matches!(params["operation"].as_str(), Some("items" | "item" | "needsYou")) {
        refuse_other_bots_items(manager, params, window)?;
    }
    if runtime_read(command, params) {
        return Ok(());
    }
    refuse_unless_window_or_person(manager, window, keyed, Some((command, params)), "change sessions or terminals")
}

/// The guard of [`refuse_bot_runtime_call`] and [`refuse_unless_the_window`],
/// for a call that `what`: the window passes; where it proves itself
/// (`keyed`) nothing else does; elsewhere a caller is placed, and passes
/// only from a session no bot works for, or with no session but a terminal
/// of the person's own. A bot's own duties (`call`, [`own_duties_read`]) are
/// a read of its own, which its session makes keyed or not (PRO-471).
fn refuse_unless_window_or_person(manager: &SessionManager, window: Option<(i32, u64)>, keyed: bool, call: Option<(&str, &Value)>, what: &str) -> Result<(), ControlError> {
    let pid = match crate::hooks::caller() {
        // In-process: no peer to place.
        crate::hooks::Peer::InProcess => return Ok(()),
        crate::hooks::Peer::Unreadable => return Err(gone()),
        crate::hooks::Peer::Pid(pid) => pid,
    };
    #[cfg(unix)]
    {
        if is_the_window(window, pid) {
            return Ok(());
        }
        // Its duties and its week of duties (PRO-471, PRO-473): every read
        // `own_duties_read` lets a bot's session make of its own.
        let duties = call.filter(|(command, params)| *command == "runtime.session.bots" && matches!(params["operation"].as_str(), Some("duties" | "dutyWeek")));
        // Not placed: no other process does this here, whoever it is, but for
        // a bot's session reading its own duties.
        if keyed {
            if let Some((command, params)) = duties {
                let caller = Caller::of_process(manager, &json!({}), Some(pid));
                caller.refuse_gone()?;
                if own_duties_read(command, params, caller.bot.as_deref()) {
                    return Ok(());
                }
            }
            log::warn!("refused a call to {what} from process {pid}: not the TerminalX window");
            return Err(window_only(what));
        }
        let caller = Caller::of_process(manager, &json!({}), Some(pid));
        caller.refuse_gone()?;
        // A bot reads its own duties, and no other bot's (PRO-471).
        if duties.is_some_and(|(command, params)| own_duties_read(command, params, caller.bot.as_deref())) {
            return Ok(());
        }
        if caller.bot.is_some() {
            return Err(caller.forbidden(&format!("{what} through the runtime directly")));
        }
        if caller.placed.is_none() && !own_terminal(pid) {
            return Err(ControlError::new(
                "person_required",
                format!("This call would {what}, and came from a process that is not the TerminalX window, runs in no TerminalX pane and has no terminal of its own: while Bots is on, it may be a bot's."),
                Some("Use the `terminalx` commands, or run it in a terminal of your own.".into()),
            ));
        }
    }
    #[cfg(not(unix))]
    let _ = (manager, window, pid, keyed, call, what);
    Ok(())
}

/// A process placed in a bot's session asks for a work list through the runtime: only its own bot's.
/// The window's own reads are not placed; a caller that cannot be placed is refused, never let through.
fn refuse_other_bots_items(manager: &SessionManager, params: &Value, window: Option<(i32, u64)>) -> Result<(), ControlError> {
    let pid = match crate::hooks::caller() {
        crate::hooks::Peer::InProcess => return Ok(()),
        crate::hooks::Peer::Unreadable => return Err(gone()),
        crate::hooks::Peer::Pid(pid) => pid,
    };
    #[cfg(unix)]
    if window.is_some_and(|(window, started)| window == pid && crate::serve_cli::consent::started_at(pid) == Some(started)) {
        return Ok(());
    }
    #[cfg(not(unix))]
    let _ = window;
    let caller = Caller::of_process(manager, &json!({}), Some(pid));
    caller.refuse_gone()?;
    let Some(bot) = caller.bot.as_deref() else { return Ok(()) };
    let own = params["operation"].as_str() != Some("needsYou") && params["params"]["id"].as_str() == Some(bot);
    if own {
        return Ok(());
    }
    Err(caller.forbidden("read another bot's work list, or every bot's questions: `terminalx bots items list` shows its own"))
}

/// Whether a call reads bot `bot`'s own duties. The window and a person's
/// terminal read any bot's; a process in a bot's session reads only its own.
#[cfg_attr(not(unix), allow(dead_code))]
fn own_duties_read(command: &str, params: &Value, bot: Option<&str>) -> bool {
    // The week of duties (PRO-473) likewise, for its own bot only: never every bot's.
    command == "runtime.session.bots" && matches!(params["operation"].as_str(), Some("duties" | "dutyWeek")) && bot.is_some_and(|bot| params["params"]["id"].as_str() == Some(bot))
}

/// The `runtime.session.*` and `runtime.pty.*` calls that only read, which
/// a process in a bot's session may make (PRO-468).
fn runtime_read(command: &str, params: &Value) -> bool {
    if let Some(method) = command.strip_prefix("runtime.session.") {
        return match method {
            // `memoryView` and `memoryLook` record edits found outside the app: not reads.
            "bots" => matches!(params["operation"].as_str(), Some("list" | "get" | "templates" | "roleRead" | "spentToday" | "memoryText" | "roleDiff" | "items" | "item" | "needsYou" | "checkinsList" | "fixes")),
            "list" | "log" | "automations" | "automationRuns" | "automationIssues" | "paneAgents" | "resourceOverview" | "resourceSample" | "usage" | "quotaPace"
            | "activity" | "events" | "eventsTail" | "eventsOpen" | "eventsChunk" | "eventsClose" | "status" | "pane" | "queued" | "rowStatuses" | "accountSupport" => true,
            // `questions` answers pending requests and `heldQueue` sends to an idle tab: neither is a read.
            _ => false,
        };
    }
    matches!(
        command.strip_prefix("runtime.pty."),
        Some("environmentReady" | "mobileDrivers" | "shells" | "stats" | "visibleShells" | "agentSetupRunning" | "agentLoginTabs")
    )
}

/// A bots operation of the runtime that gives a bot more than it has
/// (`bots::enforce::needs_person`) is applied only with the window's proof
/// that a person sent it, as pairing is (`serve_cli::consent`): the control
/// token alone is in every agent tab's environment. Without a window, only a
/// person's own terminal may. An `update` is judged under the store's lock
/// (`bots::update_as`): here it is only told whether a person was shown to
/// have asked, and a proof that fails is said at once when the update looks
/// like it gives more, so the window can repair what it can.
fn bots_from_a_person(run: &Path, params: &mut Value, window: &crate::serve_cli::consent::Window) -> Result<(), ControlError> {
    use crate::serve_cli::consent;
    let operation = params["operation"].as_str().unwrap_or_default().to_owned();
    let witnessed = params.get(consent::PARAM).is_some();
    if operation == "update" {
        let proof = witnessed.then(|| consent::verify_for(run, params, window));
        let proved = matches!(proof, Some(Ok(())));
        if let Some(Err(error)) = proof {
            if crate::bots::enforce::needs_person(&operation, &params["params"]) {
                return Err(bots_refusal(&operation, error, window));
            }
        }
        if let Some(inner) = params["params"].as_object_mut() {
            inner.insert(crate::bots::BY_PERSON.into(), json!(proved));
        }
        return Ok(());
    }
    if operation == "itemAnswer" {
        // PRO-476: whether the answer approves a run is judged again under the list's lock (`items::answer_as`),
        // so the question cannot change into one that does after this check: it is told whether a person asked.
        let mut proved = witnessed && consent::verify_for(run, params, window).is_ok();
        if !proved && crate::bots::enforce::needs_person(&operation, &params["params"]) {
            consent::verify_for(run, params, window).map_err(|error| bots_refusal(&operation, error, window))?;
            proved = true;
        }
        if let Some(inner) = params["params"].as_object_mut() {
            inner.insert(crate::bots::BY_PERSON.into(), json!(proved));
        }
        return Ok(());
    }
    if !crate::bots::enforce::needs_person(&operation, &params["params"]) {
        if let Some(object) = params.as_object_mut() {
            object.remove(consent::PARAM);
        }
        return Ok(());
    }
    consent::verify_for(run, params, window).map_err(|error| bots_refusal(&operation, error, window))
}

#[cfg(test)]
thread_local! {
    /// Tests run with no window; they say whether one could confirm.
    static TEST_WINDOW_CONFIRMS: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
}

/// [`refuse_bot_runtime_call`] on a runtime whose window cannot prove itself.
#[cfg(test)]
#[cfg_attr(not(unix), allow(dead_code))]
fn refuse_bot_runtime_call_unkeyed(manager: &SessionManager, command: &str, params: &Value, window: Option<(i32, u64)>) -> Result<(), ControlError> {
    refuse_bot_runtime_call(manager, command, params, window, false)
}

#[cfg(test)]
thread_local! {
    /// A test's stand-in for a sender at a terminal of its own: CI has none.
    static TEST_OWN_TERMINAL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// `run`, with every sender it judges taken for a person at a terminal of their own.
#[cfg(all(test, unix))]
pub(crate) fn at_a_terminal<T>(run: impl FnOnce() -> T) -> T {
    TEST_OWN_TERMINAL.with(|own| own.set(true));
    let result = run();
    TEST_OWN_TERMINAL.with(|own| own.set(false));
    result
}

#[cfg(test)]
thread_local! {
    /// A test's desktop launch that could not pin the window's key.
    static TEST_WINDOW_UNPINNED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
thread_local! {
    /// The seed of the window key a test pins, as a desktop launch would.
    static TEST_WINDOW_KEY: std::cell::Cell<Option<[u8; 32]>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
thread_local! {
    /// The window's process as a test registers it (pid, start time).
    static TEST_WINDOW_PROCESS: std::cell::Cell<Option<(i32, u64)>> = const { std::cell::Cell::new(None) };
}

/// Whether a window here can confirm a resume asked for from the command line.
fn resume_confirmable() -> bool {
    #[cfg(test)]
    return TEST_WINDOW_CONFIRMS.with(|confirms| confirms.get());
    #[cfg(not(test))]
    return window_can_confirm(&crate::serve_cli::consent::Window::current());
}

/// What a Bots action is called where it is refused.
fn bots_action(operation: &str) -> &'static str {
    match operation {
        "resume" => "resume a bot",
        "resumeAll" => "resume every bot",
        "dismissResume" => "keep a bot paused",
        "create" => "hire a bot",
        "delete" => "delete a bot",
        "roleWrite" | "roleRestore" => "change a bot's role",
        "memoryAdd" | "memoryForget" | "memoryUndo" => "change a bot's memory",
        "dutySave" => "add or change a bot's duty",
        "dutySwitch" => "switch a bot's duty on",
        "dutyDelete" => "remove a bot's duty",
        "dutyDuplicate" => "copy a bot's duty",
        "dutyRun" => "run a bot's duty",
        "dutyTryCheck" => "try a duty's first check",
        "quietHours" => "change a bot's quiet hours",
        "itemHand" => "hand a bot's item to another bot",
        "suggestionStart" => "start a bot's suggestion",
        "briefWrite" => "change the team brief",
        "itemAnswer" => "approve a bot's run",
        "chatAppLink" => "link a chat to a bot",
        "chatAppUnlink" => "unlink a bot's chat",
        "chatAppAlsoSends" => "send a bot's replies to a chat app",
        _ => "give a bot more access, change who it reports to or turn its memory back on",
    }
}

/// Whether a person can confirm a Bots action here at all: the TerminalX
/// window on macOS or Windows signs for one (`serve_cli::consent`).
fn window_can_confirm(window: &crate::serve_cli::consent::Window) -> bool {
    (cfg!(target_os = "macos") || cfg!(windows)) && !matches!(window, crate::serve_cli::consent::Window::Headless)
}

/// A refusal of a Bots action, said as one: the code a window repairs by
/// (`window_consent::unverifiable`) is kept, the words are of the action.
fn bots_refusal(operation: &str, mut error: ControlError, window: &crate::serve_cli::consent::Window) -> ControlError {
    let action = bots_action(operation);
    if !window_can_confirm(window) {
        error.message = format!("To {action} needs the TerminalX window on a Mac, which confirms that you asked. This TerminalX has none that can.");
        error.recovery = Some("Use TerminalX on a Mac for this.".into());
    } else if error.code == "pairing_unavailable" {
        error.message = format!("TerminalX could not confirm that you asked to {action}: the runtime running now was not started by this window.");
        error.recovery = Some("Restart the runtime (Settings → Updates and devices → Machines and SSH → Restart runtime), then try again.".into());
    } else {
        // `window_consent::unverifiable` reads the refusal's own words: they stay, after ours.
        error.message = format!("Only you may {action}, in the TerminalX window: {}", error.message);
        error.recovery = Some("An agent cannot do this; tell the person what you need.".into());
    }
    error
}

/// Who a `terminalx` command runs for (PRO-468), worked out on this side:
/// first from the process that sent it (the kernel says which, and
/// `SessionManager::session_of_process` places it in the tab whose agent or
/// terminal it runs under), then from the session it names, proved by the
/// tab's launch secret or not. Naming a session can only take rights away: a
/// caller placed in a bot's session is that bot's whatever it says. A caller
/// that cannot be placed is the owner only from a terminal of its own; with
/// none (a process that left its tab behind), it does nothing only a person
/// does, and starts nothing while any bot is paused.
struct Caller {
    /// The bot's id, its name when it can be read, and whether it is paused
    /// (a bot that cannot be read now counts as paused).
    bot: Option<String>,
    name: String,
    paused: bool,
    /// What the bot's owner lets it do (`BotAccess::effective`); read and
    /// report when the bot cannot be read.
    access: crate::bots::BotAccess,
    verified: bool,
    /// The session that works for the bot the caller runs in.
    session: Option<String>,
    /// Where the kernel places the caller among the runtime's panes, whatever it works for.
    placed: Option<crate::session::Placed>,
    /// The cryptographically verified per-tab capability token, when the request
    /// authenticated with a scoped tab token instead of the master token (S-01).
    cap: Option<crate::hooks::TabCapability>,
    /// Cached resolved `SessionEntry` from `cap` or `placed` so subsequent
    /// checks do not re-read `index.json` multiple times per RPC (P-58).
    resolved_entry: Option<index::SessionEntry>,
    /// The process the kernel says sent the command; `None` in-process or off unix.
    #[cfg_attr(not(unix), allow(dead_code))]
    peer: Option<i32>,
    /// That process had exited, or was a zombie, when it was looked at: it
    /// cannot be placed, so nothing it asks for that matters is done.
    gone: bool,
    /// Where it runs could not be worked out (the sessions could not be read).
    incomplete: bool,
}

/// Verified read-only control commands allowed for restricted scoped tabs,
/// bots, and unplaced callers under default-deny (S-01, S-16).
const READ_ONLY_COMMANDS: &[&str] = &[
    "status",
    "config.show",
    "setup.status",
    "quota.pace",
    "projects.list",
    "sessions.list",
    "sessions.show",
    "sessions.usage",
    "sessions.report",
    "sessions.children",
    "sections.list",
    "tabs.list",
    "read",
    "wait",
    "permissions.list",
    "worktrees.list",
    "review.comments",
    "mcp.workspace_diff",
    "mcp.terminal_output",
    "mcp.diff_comments",
    "mcp.update_progress",
    "mcp.open_browser_tab",
    "mcp.ask_user_question",
    "mcp.manage_swarm",
    "mcp.post_message",
    "mcp.read_board",
    "mcp.swarm_wait",
    "mcp.memory_read",
    "mcp.memory_search",
    "artifacts.list",
    "issues.list",
    "issues.view",
    "pipelines.list",
    "pipelines.show",
    "runs.list",
    "runs.show",
    "bots.list",
    "bots.show",
    "bots.fixes.list",
    "automations.list",
    "automations.show",
    "automations.runs",
    "cloud.status",
    "cloud.projects.list",
    "cloud.sessions.list",
    "cloud.read",
    "cloud.wait",
    "machine.list",
    "machine.status",
    "machine.projects.list",
    "machine.sessions.list",
    "machine.tabs.list",
    "machine.read",
    "machine.wait",
    "machine.permissions.list",
    "machine.worktrees.list",
    "vm.inventory",
    "vm.status",
    "workstreams.report.get",
    "workstreams.changelog.list",
];

/// Whether `command` is one of the verified read-only commands: for a tool
/// that forwards one to prove it reads only.
#[cfg(test)]
pub(crate) fn is_read_only_command(command: &str) -> bool {
    READ_ONLY_COMMANDS.contains(&command)
}

/// All that a conversation on outside text ([`crate::outside_work`]) asks of
/// the app: a reviewer's notes on the change in its own workspace, and how far
/// it has come. A command is added here only if a run's own prompts need it.
const OUTSIDE_WORK_COMMANDS: &[&str] = &["review.comments", "review.comment", "mcp.update_progress"];

/// Bot self-service commands scoped to the calling bot itself.
const BOT_SELF_SERVICE_COMMANDS: &[&str] = &[
    "bots.memory.list",
    "bots.memory.add",
    "bots.memory.forget",
    "bots.memory.tidy",
    "bots.items.list",
    "bots.items.show",
    "bots.items.add",
    "bots.items.set",
    "bots.items.ask",
    "bots.items.plan",
    "bots.items.ask-merge",
    "bots.items.check",
    "bots.items.comment",
    "bots.items.done",
    "bots.handoff",
    "bots.tell",
    "bots.handoffs",
    "bots.suggest",
    "bots.fixes.log",
    "bots.fixes.list",
    "bots.post",
    "bots.reply",
    "bots.message",
    "bots.dutyOff",
    "bots.checkins.add",
    "bots.checkins.list",
    "bots.checkins.run",
    "bots.checkins.cancel",
    "bots.pause",
    "bots.pauseAll",
];

/// The commands behind the MCP session tools (`mcp_server::SESSION_TOOLS`):
/// only a tab in auto or bypass-permissions mode runs them.
const SESSION_TOOL_COMMANDS: &[&str] = &[
    "sessions.create",
    "send",
    "sessions.rename",
    "sessions.archive",
    "workstreams.report.publish",
    "workstreams.changelog.append",
    "sections.manage",
    "sessions.status",
    "sessions.pin",
    "sessions.unpin",
];

pub(crate) fn permission_mode_rank(mode: &str) -> u8 {
    match mode {
        "plan" => 0,
        "manual" => 1,
        "acceptEdits" => 2,
        "auto" | "bypassPermissions" => 3,
        // Unknown modes fail closed as restricted.
        _ => 0,
    }
}

fn bot_access_rank(access: &crate::bots::BotAccess) -> u8 {
    match access.effective() {
        crate::bots::BotAccess::ReadReport | crate::bots::BotAccess::Other(_) => 0,
        crate::bots::BotAccess::AskOutward => 1,
        crate::bots::BotAccess::Full => 2,
    }
}

fn cap_bot_access(raw: &str) -> (crate::bots::BotAccess, bool) {
    match raw {
        "full" => (crate::bots::BotAccess::Full, false),
        "askOutward" => (crate::bots::BotAccess::AskOutward, false),
        "paused" => (crate::bots::BotAccess::ReadReport, true),
        _ => (crate::bots::BotAccess::ReadReport, false),
    }
}

impl Caller {
    fn of(manager: &SessionManager, params: &Value) -> Self {
        match crate::hooks::caller() {
            crate::hooks::Peer::Pid(pid) => Self::of_process(manager, params, Some(pid)),
            crate::hooks::Peer::InProcess => Self::of_process(manager, params, None),
            // A sender that cannot be read is one that is gone (unconditional, S-08).
            crate::hooks::Peer::Unreadable => {
                let mut caller = Self::of_process(manager, params, None);
                caller.gone = true;
                caller
            }
        }
    }

    fn of_process(manager: &SessionManager, params: &Value, peer: Option<i32>) -> Self {
        let cap = crate::hooks::caller_capability();
        // S-08: Always resolve OS peer-PID ancestry unconditionally, even when
        // `!bots::enabled()`, so restricted workers/tabs cannot spoof `params["caller"]`.
        #[cfg(unix)]
        let (placing, gone) = (
            peer.map(|pid| manager.session_of_process(pid)).transpose(),
            peer.is_some_and(|pid| !crate::serve_cli::consent::alive(pid)),
        );
        #[cfg(not(unix))]
        let (placing, gone): (anyhow::Result<Option<Option<crate::session::Placed>>>, bool) = {
            let _ = peer;
            (Ok(None), false)
        };
        let (placed, mut incomplete) = match placing {
            Ok(placed) => (placed.flatten(), false),
            Err(error) => {
                log::warn!("place the process that sent a command: {error:#}");
                (None, true)
            }
        };
        let placed_entry = match placed.as_ref().and_then(|placed| placed.session.as_deref()) {
            Some(session) => match index::get(session) {
                Ok(entry) => Some(entry),
                Err(error) => {
                    log::warn!("read session {session} to see whom its process works for: {error:#}");
                    incomplete = true;
                    None
                }
            },
            None => None,
        };
        // Avoid a redundant `index::get` when the capability token names the same session (P-58).
        let cap_entry = match cap.as_ref() {
            Some(c) if placed_entry.as_ref().is_some_and(|e| e.id == c.session_id) => placed_entry.clone(),
            Some(c) => index::get(&c.session_id).ok(),
            None => None,
        };
        let resolved_entry = cap_entry.clone().or_else(|| placed_entry.clone());
        let nobody = Self {
            bot: None,
            name: String::new(),
            paused: false,
            access: crate::bots::BotAccess::Full,
            verified: false,
            session: None,
            placed: placed.clone(),
            cap: cap.clone(),
            resolved_entry: resolved_entry.clone(),
            peer,
            gone,
            incomplete,
        };
        if !crate::bots::enabled() {
            return nobody;
        }
        // A kernel-placed or token-authenticated caller's self-reported claim is never trusted.
        let claimed = if placed.is_some() || cap.is_some() {
            None
        } else {
            params["caller"]["session"].as_str().and_then(|id| index::get(id).ok())
        };
        let proved = || match (claimed.as_ref(), params["caller"]["tab"].as_str()) {
            (Some(session), Some(tab)) => manager.authenticates_cli(&session.id, tab, params["hookToken"].as_str().unwrap_or_default()),
            _ => false,
        };
        let (id, verified, session) = match placed_entry
            .as_ref()
            .and_then(|entry| crate::bots::chat::acting_bot(entry).map(|id| (id, entry.id.clone())))
        {
            Some((id, session)) => (id, true, session),
            None => match cap_entry
                .as_ref()
                .and_then(|entry| crate::bots::chat::acting_bot(entry).map(|id| (id, entry.id.clone())))
                .or_else(|| {
                    cap.as_ref()
                        .and_then(|c| c.bot_id.clone().map(|id| (id, c.session_id.clone())))
                }) {
                Some((id, session)) => (id, true, session),
                None => match claimed
                    .as_ref()
                    .and_then(|entry| crate::bots::chat::acting_bot(entry).map(|id| (id, entry.id.clone())))
                {
                    Some((id, session)) => (id, proved(), session),
                    None => return nobody,
                },
            },
        };
        let (name, mut paused, mut access) = match crate::store::bots::get(&id) {
            Ok(Some(bot)) => (bot.name, bot.paused.is_some(), bot.access.effective()),
            // A bot that is gone leaves an ordinary session behind unless the token bound it.
            Ok(None) => return nobody,
            Err(_) => ("Its bot".to_owned(), true, crate::bots::BotAccess::ReadReport),
        };
        // Enforce the tighter of live bot access and capability-token access (S-01).
        if let Some(raw) = cap.as_ref().and_then(|c| c.bot_access.as_deref()) {
            let (cap_access, cap_paused) = cap_bot_access(raw);
            if cap_paused {
                paused = true;
            }
            if bot_access_rank(&cap_access) < bot_access_rank(&access) {
                access = cap_access;
            }
        }
        Self { bot: Some(id), name, paused, access, verified, session: Some(session), placed, cap, resolved_entry, peer, gone, incomplete }
    }

    /// The session the command runs in, resolved from authenticated capability
    /// token or kernel PID placement; only falls back to `params["caller"]` for
    /// in-process callers (never for socket peers, S-08).
    fn resolved_session(&self, params: &Value) -> Option<index::SessionEntry> {
        if self.cap.is_some() || self.placed.is_some() {
            return self.resolved_entry.clone();
        }
        if self.peer.is_some() {
            return None;
        }
        params["caller"]["session"].as_str().and_then(|id| index::get(id).ok())
    }

    /// Backwards-compatible alias for callers inside `control.rs`.
    #[allow(dead_code)]
    fn session(&self, params: &Value) -> Option<index::SessionEntry> {
        self.resolved_session(params)
    }

    /// The caller's tab in [`Self::resolved_session`].
    fn tab(&self, params: &Value) -> Option<String> {
        if let Some(cap) = &self.cap {
            return Some(cap.tab_id.clone());
        }
        if let Some(placed) = &self.placed {
            return placed.tab.clone();
        }
        if self.peer.is_some() {
            return None;
        }
        params["caller"]["tab"].as_str().map(str::to_owned)
    }

    /// Whether the caller is a limited orchestration worker (S-08): checks the
    /// capability token role, kernel-placed session, and (only in-process) claim.
    fn is_orchestration_worker(&self, params: &Value) -> bool {
        if self
            .cap
            .as_ref()
            .is_some_and(|cap| matches!(cap.orchestration_role.as_str(), "worker" | "verifier"))
        {
            return true;
        }
        if self
            .resolved_entry
            .as_ref()
            .is_some_and(crate::orchestration::guard::limited)
        {
            return true;
        }
        // Only for in-process callers (no socket peer and no scoped token) may
        // `params["caller"]["session"]` further tighten limits.
        self.peer.is_none()
            && self.cap.is_none()
            && self.placed.is_none()
            && params["caller"]["session"]
                .as_str()
                .and_then(|id| index::get(id).ok())
                .is_some_and(|entry| crate::orchestration::guard::limited(&entry))
    }

    /// Whether the caller cryptographically or via OS kernel placement proves
    /// it is running inside `(session_id, expected_tab)` (S-08). Never trusts
    /// unverified `params["caller"]` alone.
    fn verified_matches_session(
        &self,
        session_id: &str,
        expected_tab: Option<&str>,
        manager: &SessionManager,
        params: &Value,
    ) -> bool {
        if let Some(cap) = &self.cap {
            return cap.session_id == session_id
                && expected_tab.is_none_or(|tab| cap.tab_id == tab);
        }
        if let Some(placed) = &self.placed {
            return placed.session.as_deref() == Some(session_id)
                && expected_tab.is_none_or(|tab| placed.tab.as_deref() == Some(tab));
        }
        match (params["caller"]["session"].as_str(), params["caller"]["tab"].as_str()) {
            (Some(session), Some(tab)) => {
                session == session_id
                    && expected_tab.is_none_or(|lead_tab| lead_tab == tab)
                    && manager.authenticates_cli(session, tab, params["hookToken"].as_str().unwrap_or_default())
            }
            _ => false,
        }
    }

    /// A caller the kernel names, that no tab holds, with no terminal of its
    /// own (not one of the runtime's): asked only when it matters.
    fn unplaced_without_terminal(&self) -> bool {
        #[cfg(unix)]
        return self.placed.is_none() && self.cap.is_none() && self.peer.is_some_and(|pid| !own_terminal(pid));
        #[cfg(not(unix))]
        false
    }

    /// Whether the process that sent this is in no TerminalX pane, not under
    /// the runtime, and has a controlling terminal of its own: a person at a
    /// terminal, as far as the kernel can say (`person_terminal`).
    fn in_a_terminal_of_its_own(&self) -> bool {
        #[cfg(unix)]
        return self.placed.is_none() && self.cap.is_none() && self.peer.is_some_and(own_terminal);
        #[cfg(not(unix))]
        false
    }

    /// Refused when the process that sent it was gone before it could be
    /// placed, or where it runs could not be worked out.
    fn refuse_gone(&self) -> Result<(), ControlError> {
        if self.gone {
            return Err(gone());
        }
        if self.incomplete {
            return Err(ControlError::new(
                "person_required",
                "TerminalX could not tell where the process that sent this runs, so this action is not allowed.",
                Some("Try again from TerminalX itself, or from a terminal of your own.".into()),
            ));
        }
        Ok(())
    }

    /// Refused unless only a person could have sent it from here: not a
    /// bot's session, not a scoped agent tab, and not a process with no tab and no terminal.
    fn person_only(&self, what: &str) -> Result<(), ControlError> {
        self.refuse_gone()?;
        if self.bot.is_some() {
            return Err(ControlError::new(
                "forbidden",
                format!("A bot, and a session a bot started, does not {what}. Only your owner does, in TerminalX."),
                Some("Tell your owner what you need and why; do not try another way.".into()),
            ));
        }
        if self.cap.is_some() {
            return Err(ControlError::new(
                "forbidden",
                format!("An agent tab cannot {what}. Only a person may do this in TerminalX or their own terminal."),
                Some("Tell your owner what you need and why.".into()),
            ));
        }
        if self.unplaced_without_terminal() {
            return Err(ControlError::new(
                "person_required",
                format!("Only a person may {what}, and this command came from a process outside every TerminalX pane, with no terminal of its own."),
                Some("Run it in a terminal of your own, or use TerminalX itself.".into()),
            ));
        }
        Ok(())
    }

    fn verified_bot(&self) -> Option<String> {
        self.bot.clone().filter(|_| self.verified)
    }

    /// Refused while the bot it works for is paused: a paused bot starts no work of its own.
    fn refuse_while_paused(&self, what: &str) -> Result<(), ControlError> {
        if self.bot.is_none() || !self.paused {
            return Ok(());
        }
        Err(ControlError::new(
            "bot_paused",
            format!("{} is paused, so a session that works for it does not {what} until its owner resumes it.", self.name),
            Some("Answer in this conversation, and tell your owner what you would start once resumed.".into()),
        ))
    }

    /// Refused unless the bot may act outward on its own: full access, and
    /// not paused. What these do leaves this computer with the owner's own
    /// GitHub or Linear sign-in (a push, a merge, a comment), and a bot that
    /// asks first, or only reads and reports, has its owner do it (PRO-489).
    fn refuse_outward(&self, what: &str) -> Result<(), ControlError> {
        self.refuse_while_paused(what)?;
        if self.access == crate::bots::BotAccess::Full {
            return Ok(());
        }
        Err(ControlError::new(
            "forbidden",
            match self.access {
                crate::bots::BotAccess::AskOutward => format!("{} asks its owner before anything that leaves this computer, so a session that works for it does not {what}: that is done with the owner's own sign-in.", self.name),
                _ => format!("{} only reads and reports, so a session that works for it does not {what}: that is done with the owner's own sign-in.", self.name),
            },
            Some("Tell your owner what you would do and why; they can do it in TerminalX, or give the bot full access.".into()),
        ))
    }

    /// A paused bot starts, prompts and resumes nothing in a cloud workspace
    /// (PRO-514). Refused as `forbidden`, as all of a bot's cloud work was
    /// before it could be held.
    fn refuse_cloud_while_paused(&self) -> Result<(), ControlError> {
        if self.bot.is_none() || !self.paused {
            return Ok(());
        }
        Err(ControlError::new(
            "forbidden",
            format!("{} is paused, so a session that works for it does not start, prompt or resume work in a cloud workspace until its owner resumes it.", self.name),
            Some("Answer in this conversation, and tell your owner what you would start once resumed.".into()),
        ))
    }

    /// Run `cloud.<action>` through `run` (the window), held to the bot the
    /// caller works for (PRO-514, `bots::cloud`): the same limit its local
    /// sessions are held to, read now, so a change to the bot's access
    /// reaches its next cloud launch, prompt or resume.
    ///
    /// - `sessions.create` starts in a mode no wider than the limit, on an
    ///   agent a bot's work runs on, and is recorded as the bot's. Below full
    ///   access it starts no issue pipeline: what a pipeline pushes and
    ///   merges from the workspace could not be asked about first.
    /// - `send` reaches only a cloud session recorded as the same bot's, and
    ///   carries the limit, which the window sets on the tab first.
    /// - `resume` carries the limit for the bot's sessions in the workspace.
    ///
    /// Any other caller's command goes on as it came, less a hold it wrote itself.
    fn cloud(&self, action: &str, mut params: Value, run: impl FnOnce(Value) -> Result<Value, ControlError>) -> Result<Value, ControlError> {
        use crate::bots::cloud;
        if let Some(object) = params.as_object_mut() {
            object.remove(cloud::HOLD_PARAM);
        }
        let Some(bot) = self.bot.as_deref().filter(|_| cloud::HELD.contains(&action)) else { return run(params) };
        // Its bot is gone, or Bots is off: an ordinary session.
        let Some(limit) = crate::bots::chat::bot_limit(bot, "a cloud session") else { return run(params) };
        if !params.is_object() {
            return Err(ControlError::invalid("Missing parameters."));
        }
        let unreadable = |error: anyhow::Error| {
            log::warn!("read the cloud sessions that work for {bot}: {error:#}");
            self.forbidden("work in a cloud workspace while the record of its cloud sessions cannot be read")
        };
        let mut hold = serde_json::Map::new();
        if let Some(mode) = cloud::hold(&limit) {
            hold.insert("mode".into(), mode);
        }
        // The organisation its conversation works in (PRO-483): cloud time is billed to the organisation the work is
        // for, so the window takes only that one's workspaces. `personal` is the account's personal organisation;
        // empty (a place the bot no longer works in, a session that cannot be read) is none.
        hold.insert("org".into(), json!(cloud::hold_org(bot, self.session.as_deref())));
        let full_access = self.access == crate::bots::BotAccess::Full && !self.paused;
        match action {
            "sessions.create" => {
                let agent = optional_string(&params, "agent").unwrap_or_else(|| "claude".into());
                if !full_access && !crate::bots::chat::takes_bot_instructions(&agent) {
                    return Err(self.forbidden(&format!("start a cloud session on {agent}: a bot's work runs on Claude Code, Codex, or Antigravity, which can be held to its access")));
                }
                params["mode"] = json!(cloud::launch_mode(&limit, params["mode"].as_str()));
                if !cloud::widest(&limit) {
                    params["noPipeline"] = json!(true);
                    if let Some(object) = params.as_object_mut() {
                        object.remove("resolveConflicts");
                    }
                }
                params[cloud::HOLD_PARAM] = Value::Object(hold);
                let mut result = run(params)?;
                let workspace = result["workspace"].as_str().map(str::to_owned);
                let session = result["session"].as_str().map(str::to_owned);
                let recorded = match workspace {
                    Some(workspace) => cloud::record(bot, &workspace, session.as_deref()),
                    None => Err(anyhow::anyhow!("the window named no workspace")),
                };
                if let Err(error) = recorded {
                    // Started, and not this bot's on record: said, since its session cannot prompt it.
                    log::warn!("record the cloud session {} started: {error:#}", self.name);
                    result["botNote"] = json!(format!("This cloud session started, but TerminalX could not record it as {}'s, so a session that works for {} cannot prompt it. Tell your owner.", self.name, self.name));
                }
                Ok(result)
            }
            "send" => {
                let target = required_string(&params, "target")?;
                let works = cloud::works_for(bot, target.trim()).map_err(unreadable)?;
                match works {
                    cloud::Works::Session => {}
                    // The window knows which session a workspace's launch started.
                    cloud::Works::Launch => {
                        hold.insert("launchOnly".into(), json!(true));
                    }
                    cloud::Works::No => return Err(self.forbidden("prompt a cloud session that does not work for the same bot")),
                }
                params[cloud::HOLD_PARAM] = Value::Object(hold);
                let result = run(params)?;
                if works == cloud::Works::Launch {
                    if let Err(error) = cloud::record(bot, target.trim(), Some(target.trim())) {
                        log::warn!("record the first cloud session of a workspace {} created: {error:#}", self.name);
                    }
                }
                Ok(result)
            }
            _ => {
                let workspace = required_string(&params, "workspace")?;
                let (sessions, launch) = cloud::sessions_in(bot, workspace.trim()).map_err(unreadable)?;
                hold.insert("sessions".into(), json!(sessions));
                hold.insert("launch".into(), json!(launch));
                params[cloud::HOLD_PARAM] = Value::Object(hold);
                run(params)
            }
        }
    }

    fn forbidden(&self, what: &str) -> ControlError {
        ControlError::new(
            "forbidden",
            format!("A session that works for a bot ({}) does not {what}.", self.name),
            Some("Tell your owner what you need and why; do not try another way.".into()),
        )
    }

    /// [`Self::forbidden`] where the bot may reach the same end another way: the hint names it, so it goes on.
    fn forbidden_but(&self, what: &str, way: &str) -> ControlError {
        ControlError { recovery: Some(way.into()), ..self.forbidden(what) }
    }

    /// Enforce least privilege for a scoped per-tab capability token (S-01).
    /// Runs BEFORE every command handler (`local_vm.request`, `window::supported`,
    /// `runtime.*`, and mutating session/project/worktree/permission RPCs).
    fn gate_scoped_tab(&self, cap: &crate::hooks::TabCapability, command: &str, params: &Value) -> Result<(), ControlError> {
        let deny = |why: String| {
            ControlError::new(
                "forbidden",
                why,
                Some("Agent tabs use scoped least-privilege credentials and cannot invoke privileged control surfaces.".into()),
            )
        };
        // Unconditionally forbidden for EVERY agent tab regardless of permission mode.
        if matches!(command, "permissions.allow" | "permissions.deny" | "local_vm.request")
            || command.starts_with("computer.selfUi.")
            || matches!(command, "window.open" | "window.quit" | "window.stopAllAndQuit" | "window.terminalCounters")
        {
            return Err(deny(format!("Agent tabs cannot invoke `{command}`.")));
        }
        if command.starts_with("runtime.") {
            let allowed_bot_read = self.bot.is_some()
                && (runtime_read(command, params) || own_duties_read(command, params, self.bot.as_deref()));
            if !allowed_bot_read {
                return Err(deny(format!("Agent tabs cannot invoke internal runtime command `{command}`.")));
            }
        }
        // Compute effective permission mode as the most restrictive of the token's
        // baked-in mode and the tab's current live mode.
        let mut rank = permission_mode_rank(&cap.permission_mode);
        if let Ok(entry) = index::get(&cap.session_id) {
            if let Some(tab) = entry.tab(&cap.tab_id) {
                rank = rank.min(permission_mode_rank(&tab.permission_mode));
            }
        }
        let is_verifier = cap.orchestration_role == "verifier";
        let is_worker = matches!(cap.orchestration_role.as_str(), "worker" | "verifier")
            || self.is_orchestration_worker(params);
        let restricted_mode = rank < 3 || is_verifier;

        if restricted_mode {
            if READ_ONLY_COMMANDS.contains(&command) {
                return Ok(());
            }
            if command.starts_with("runtime.") && self.bot.is_some() {
                return Ok(());
            }
            if self.bot.is_some() && BOT_SELF_SERVICE_COMMANDS.contains(&command) {
                return Ok(());
            }
            // Allow `review.comment`, `review.answer` and local `artifacts.publish` scoped to the caller's own session/tab.
            if command == "artifacts.publish" && !crate::artifacts::is_team_publish(params) {
                let target_session = params["caller"]["session"].as_str();
                if target_session.is_none_or(|s| s == cap.session_id) {
                    return Ok(());
                }
            }
            if matches!(command, "review.comment" | "review.answer") && !is_verifier {
                let target_session = params["sessionId"].as_str().or(params["session"].as_str());
                let target_tab = params["tabId"].as_str().or(params["tab"].as_str());
                if target_session.is_none_or(|s| s == cap.session_id)
                    && target_tab.is_none_or(|t| t == cap.tab_id)
                {
                    return Ok(());
                }
            }
            // Allow interactive non-plan, non-verifier tabs to update shared memory
            // for their own session's project; plan/verifier tabs stay read-only.
            if matches!(command, "mcp.memory_write" | "mcp.memory_delete") && !is_verifier && rank >= 1 {
                let target_session = params["caller"]["session"].as_str();
                if target_session.is_none_or(|s| s == cap.session_id) {
                    return Ok(());
                }
            }
            if !is_verifier && SESSION_TOOL_COMMANDS.contains(&command) {
                return Err(deny(format!(
                    "Tab {} in `{}` mode cannot invoke `{command}`: starting, prompting, renaming and archiving sessions need the tab in auto or bypass-permissions mode.",
                    cap.tab_id, cap.permission_mode
                )));
            }
            return Err(deny(format!(
                "Tab {} in `{}` mode cannot invoke `{command}` (default-deny for restricted tabs).",
                cap.tab_id,
                if is_verifier { "verifier" } else { cap.permission_mode.as_str() }
            )));
        }
        if is_worker
            && (matches!(
                command,
                "projects.add"
                    | "projects.remove"
                    | "worktrees.delete"
                    | "worktrees.rename"
                    | "sessions.stop"
                    | "sessions.archive"
                    | "sessions.unarchive"
                    | "sessions.create"
                    | "sessions.pin"
                    | "sessions.unpin"
                    | "sessions.status"
                    | "sections.manage"
                    | "runs.create"
                    | "runs.start"
                    | "runs.stop"
                    | "runs.merge"
                    | "runs.sendBack"
                    | "runs.takeOver"
                    | "runs.finish"
                    | "runs.widen"
                    | "runs.note"
                    | "runs.skip"
                    | "runs.cleanup"
                    | "runs.checkFailed"
                    | "pipelines.start"
                    | "pipelines.autoMerge"
                    | "pipelines.resolveConflicts"
                    | "pipelines.act"
                    | "workstreams.report.publish"
                    | "workstreams.changelog.append"
                    | "workstreams.portfolioManager.set"
                    | "automations.create"
                    | "automations.update"
                    | "automations.setEnabled"
                    | "automations.run"
                    | "automations.delete"
            ) || command.starts_with("share.")
                || command.strip_prefix("machine.").is_some_and(|a| LIMITED_MACHINE_ACTIONS.contains(&a)))
        {
            return Err(deny(format!("An orchestration worker tab cannot invoke `{command}`.")));
        }
        Ok(())
    }

    /// Hold a conversation on outside text to [`OUTSIDE_WORK_COMMANDS`], for
    /// its own tab. It is asked by where the kernel places the caller as well
    /// as by the token it shows, before any other rule.
    fn gate_outside_work(&self, command: &str, params: &Value) -> Result<(), ControlError> {
        let placed = self.placed.as_ref().and_then(|placed| placed.session.as_deref().zip(placed.tab.as_deref()));
        let shown = self.cap.as_ref().map(|cap| (cap.session_id.as_str(), cap.tab_id.as_str()));
        for (session, tab) in placed.into_iter().chain(shown) {
            // A tab that cannot be read counts, as at its start.
            let held = index::get(session).ok().and_then(|entry| entry.tab(tab).map(|tab| crate::outside_work::began_outside(&entry, tab))).unwrap_or(true);
            if !held { continue; }
            let names = |key: &str, own: &str| params["caller"][key].as_str().is_none_or(|named| named == own);
            if !OUTSIDE_WORK_COMMANDS.contains(&command) || !names("session", session) || !names("tab", tab) {
                return Err(ControlError::new(
                    "forbidden",
                    format!("This conversation works on text from outside, such as a ticket, and cannot use `{command}`."),
                    Some("Do not try another way. Say in your report what is needed.".into()),
                ));
            }
        }
        Ok(())
    }

    /// Unified default-deny authorization gate executed BEFORE `local_vm.request`,
    /// `window::supported`, `runtime.*`, and all command handlers (S-01, S-16).
    #[cfg(test)]
    fn gate(&self, command: &str, params: &Value) -> Result<(), ControlError> {
        self.gate_with_window(command, params, None)
    }

    fn gate_with_window(&self, command: &str, params: &Value, window: Option<(i32, u64)>) -> Result<(), ControlError> {
        self.gate_outside_work(command, params)?;
        let portfolio_mutation = is_portfolio_mutation(command);
        // Check gone/unplaced peer early when Bot containment is active, caller
        // carries a scoped token, or the command mutates Portfolio state (so
        // unreadable/gone peers never fall through to human Portfolio authorization).
        if crate::bots::containment_active() || self.cap.is_some() || portfolio_mutation {
            if self.gone {
                return Err(gone());
            }
            if self.incomplete {
                return self.refuse_gone();
            }
        }
        // S-01: Scoped per-tab capability token enforcement.
        if let Some(cap) = &self.cap {
            self.gate_scoped_tab(cap, command, params)?;
        }
        // S-16: Default-deny for bot callers.
        if let Some(bot) = self.bot.as_deref() {
            return self.gate_bot(bot, command, params);
        }
        // S-16: Default-deny for unplaced processes without a terminal (excluding
        // the recognised desktop window and runtime.* commands which have their
        // own owner/window gates).
        #[cfg(unix)]
        let recognised_window = self.peer.is_some_and(|pid| is_the_window(window, pid));
        #[cfg(not(unix))]
        let recognised_window = {
            let _ = window;
            false
        };
        if !recognised_window && !command.starts_with("runtime.") {
            return self.gate_unplaced(command, params);
        }
        Ok(())
    }

    /// Default-deny gate for bot callers (S-16): explicitly allowlists only
    /// verified read-only commands, bot self-service commands, and access-checked
    /// bot workflows. Blocks `local_vm.request`, `window::supported` (`browser.*`,
    /// `computer.*`, `share.*`, `computer.selfUi.*`), `projects.add/remove`,
    /// `sessions.stop/archive`, `worktrees.delete`, `runs.merge/stop/cleanup`, etc.
    fn gate_bot(&self, bot: &str, command: &str, params: &Value) -> Result<(), ControlError> {
        self.refuse_gone()?;
        // 1. Always allow verified read-only commands.
        if READ_ONLY_COMMANDS.contains(&command) {
            return Ok(());
        }
        // 2. Allow bot self-service commands (which enforce bot ownership & access internally).
        if BOT_SELF_SERVICE_COMMANDS.contains(&command) {
            return Ok(());
        }
        // 3. Allow strictly read-only runtime queries (`refuse_bot_runtime_call` still scopes items).
        if command.starts_with("runtime.") {
            if runtime_read(command, params) || own_duties_read(command, params, Some(bot)) {
                return Ok(());
            }
            if matches!(
                command,
                "runtime.handover.plan"
                    | "runtime.handover"
                    | "runtime.stopAll"
                    | "runtime.stopAllIfIdle"
                    | "runtime.attach"
                    | "runtime.detach"
            ) {
                return Err(self.forbidden(&format!("invoke `{command}`")));
            }
            if current_window().keyed() {
                return Err(ControlError::new(
                    "person_required",
                    format!("Only the TerminalX window may invoke `{command}` while Bots is on."),
                    Some("Do this in the TerminalX window.".into()),
                ));
            }
            return Err(self.forbidden(&format!("invoke `{command}` through the runtime directly")));
        }
        // 4. Owner-only and privileged desktop/self-escalation commands are always
        // denied for bots regardless of access level.
        if command == "permissions.allow" {
            return Err(self.forbidden("approve permissions: only a person's answer counts"));
        }
        if command == "permissions.deny" {
            return Ok(());
        }
        if matches!(
            command,
            "local_vm.request"
                | "window.open"
                | "window.quit"
                | "window.stopAllAndQuit"
                | "window.terminalCounters"
                | "bots.create"
                | "bots.rename"
                | "bots.delete"
                | "bots.resume"
                | "bots.resumeAll"
        ) || command.starts_with("computer.selfUi.")
        {
            return Err(self.forbidden(&format!("invoke `{command}`")));
        }
        // 5. Full-access bots: explicit allowlist (default-deny) of autonomous
        // operational commands that preserve bot identity, org isolation, and
        // owner-only security walls. Never allow default-allow, owner-session
        // prompt injection, ungated pipeline/automation/remote-machine starts,
        // `share.*`, `computer.*`, cookie/storage/clipboard reads, or portfolio
        // manager changes.
        if self.access == crate::bots::BotAccess::Full {
            if matches!(command, "cloud.sessions.create" | "cloud.send" | "cloud.resume") {
                return self.refuse_cloud_while_paused();
            }
            if command == "pipelines.act" && OUTWARD_SAFE_ACTIONS.contains(&params["action"].as_str().unwrap_or_default()) {
                return Ok(());
            }
            if self.paused {
                return match command {
                    "sessions.create" => self.refuse_while_paused("start sessions"),
                    "runs.create" => self.refuse_while_paused("start runs"),
                    "runs.start" | "runs.sendBack" | "runs.widen" | "runs.checkFailed" | "runs.takeOver" => {
                        self.refuse_while_paused("start or steer runs")
                    }
                    "runs.merge" | "runs.stop" | "runs.finish" | "runs.note" | "runs.skip" | "runs.cleanup" => {
                        self.refuse_while_paused("steer or merge runs")
                    }
                    "pipelines.autoMerge" | "pipelines.resolveConflicts" => {
                        self.refuse_while_paused("change how an Autopilot run merges")
                    }
                    "pipelines.act" => {
                        self.refuse_while_paused("move an Autopilot run on: it pushes, reviews and merges")
                    }
                    "issues.comment" | "issues.create" | "issues.status" | "issues.assign" | "issues.label" => {
                        self.refuse_while_paused("write to an issue")
                    }
                    "artifacts.publish" => {
                        self.refuse_while_paused("publish to everyone in an organization")
                    }
                    "send" => self.refuse_while_paused("prompt sessions"),
                    other => Err(self.forbidden(&format!("invoke `{other}` while paused"))),
                };
            }
            let caller_org = self
                .session
                .as_deref()
                .and_then(|id| index::get(id).ok())
                .and_then(|entry| crate::bots::chat::session_org(&entry));
            let same_org_for_session = |entry: &index::SessionEntry| -> bool {
                let target_bot = crate::bots::chat::acting_bot(entry);
                if target_bot.as_deref() == Some(bot) {
                    return true;
                }
                let target_org = crate::bots::chat::session_org(entry);
                if target_bot.is_some() {
                    // Another bot's session: require explicit matching non-None orgs
                    // (never treat legacy `None == None` as same-org).
                    matches!((target_org.as_deref(), caller_org.as_deref()), (Some(a), Some(b)) if a == b)
                } else {
                    // Non-bot session: only reject if explicitly tagged for a different org.
                    target_org.is_none() || target_org == caller_org
                }
            };
            return match command {
                "sessions.create" => Ok(()),
                // Prompt only sessions acting for this same bot (cross-bot communication
                // must go through `bots.handoff`/`bots.tell`/`bots.message` so reporting-line
                // authorization, `<bot-message>` fencing, and pause checks are enforced).
                "send" => {
                    let target = resolve_target(&required_string(params, "target")?)?;
                    if crate::bots::chat::acting_bot(&target.session).as_deref() == Some(bot) {
                        Ok(())
                    } else {
                        Err(self.forbidden_but("prompt a session that does not work for the same bot", "To reach another bot, use `terminalx bots tell --to BOT --text \"…\"` or hand it the work with `terminalx bots handoff`. For work of your own, start a session (`terminalx sessions create`). A session of your owner's is theirs: tell them in this chat."))
                    }
                }
                // Non-prompt-injecting session lifecycle management (archiving,
                // stopping, renaming, pinning, manual status) scoped to the bot's own org.
                "sessions.stop" => {
                    let lead_selector = required_string(params, "childrenOf")?;
                    let sessions = index::stored().map_err(ControlError::internal)?;
                    if let Ok(lead) = resolve_lead(&sessions, &lead_selector) {
                        if let Some(lead_entry) = sessions.by_id(&lead.session_id) {
                            if !same_org_for_session(lead_entry) {
                                return Err(self.forbidden("stop sessions belonging to another organization"));
                            }
                        }
                        for child in sessions.iter().filter(|s| s.started_by(&lead.session_id)) {
                            if !same_org_for_session(child) {
                                return Err(self.forbidden("stop sessions belonging to another organization"));
                            }
                        }
                    }
                    Ok(())
                }
                "sessions.archive" | "sessions.unarchive" | "sessions.rename"
                | "sessions.pin" | "sessions.unpin" | "sessions.status" => {
                    let targets: Vec<String> = match params.get("sessions").and_then(Value::as_array) {
                        Some(list) => list.iter().filter_map(Value::as_str).map(str::to_string).collect(),
                        None => optional_string(params, "session").into_iter().collect(),
                    };
                    for selector in targets {
                        if let Ok(entry) = resolve_session(&selector) {
                            if !same_org_for_session(&entry) {
                                return Err(self.forbidden("manage a session from another organization"));
                            }
                        }
                    }
                    Ok(())
                }
                "runs.create" => match optional_string(params, "lead") {
                    Some(lead) if resolve_session(&lead).ok().map(|lead| lead.id) != self.session => {
                        Err(self.forbidden_but("lead a run from another session", "Run `terminalx runs create` from the session that is to lead it, without --lead."))
                    }
                    _ => Ok(()),
                },
                "runs.start" | "runs.sendBack" | "runs.widen" | "runs.checkFailed" | "runs.takeOver"
                | "runs.merge" | "runs.stop" | "runs.finish" | "runs.note" | "runs.skip" | "runs.cleanup" => Ok(()),
                "pipelines.autoMerge" | "pipelines.resolveConflicts" | "pipelines.act" => Ok(()),
                "issues.comment" | "issues.create" | "issues.status" | "issues.assign" | "issues.label" => Ok(()),
                "artifacts.publish" | "review.comment" | "review.answer" | "mcp.memory_write" | "mcp.memory_delete"
                | "workstreams.report.publish" | "workstreams.changelog.append" => Ok(()),
                "projects.add" | "worktrees.rename" => Ok(()),
                // Exact safe browser RPCs registered in `local_runtime/window.rs`
                // (excluding `browser.eval`, `browser.exec`, `browser.cookie.*`,
                // `browser.storage.*`, `browser.clipboard.*`, `browser.tab.profile.*`,
                // `browser.set.credentials`/`headers`, `browser.intercept.*`).
                "browser.status"
                | "browser.tab.list" | "browser.tab.create" | "browser.tab.show"
                | "browser.tab.current" | "browser.tab.switch" | "browser.tab.close"
                | "browser.goto" | "browser.back" | "browser.forward" | "browser.reload"
                | "browser.snapshot" | "browser.screenshot" | "browser.full-screenshot" | "browser.pdf"
                | "browser.scroll" | "browser.wait" | "browser.click" | "browser.dblclick"
                | "browser.hover" | "browser.focus" | "browser.check" | "browser.uncheck"
                | "browser.scrollintoview" | "browser.highlight" | "browser.fill" | "browser.type"
                | "browser.inserttext" | "browser.select" | "browser.clear" | "browser.select-all"
                | "browser.keypress" | "browser.drag" | "browser.upload" | "browser.download"
                | "browser.get" | "browser.is" | "browser.find"
                | "browser.mouse.move" | "browser.mouse.down" | "browser.mouse.up" | "browser.mouse.wheel"
                | "browser.console" | "browser.network" | "browser.viewport"
                | "browser.dialog.accept" | "browser.dialog.dismiss" | "browser.dialog.status" => Ok(()),
                // Exact simulator RPCs registered in `local_runtime/window.rs`.
                "simulator.status" | "simulator.list" | "simulator.open" | "simulator.boot"
                | "simulator.shutdown" | "simulator.screenshot" | "simulator.tap" | "simulator.swipe"
                | "simulator.type" | "simulator.button" | "simulator.rotate" | "simulator.open_url"
                | "simulator.install" | "simulator.launch" | "simulator.terminate"
                | "simulator.appearance" | "simulator.logs" => Ok(()),
                "vm.start" | "vm.stop" | "vm.call" | "vm.tools" | "vm.screenshot" => Ok(()),
                "pipelines.start" => Err(self.forbidden_but("start an Autopilot run: its sessions could not be held to the bot's access", "Start a session for the work yourself with `terminalx sessions create --project PROJECT --worktree --prompt \"…\"`, or ask your owner to start Autopilot.")),
                _ if command.starts_with("machine.") => {
                    Err(self.forbidden("act on another computer: it could not be held to the bot's access"))
                }
                // DEFAULT-DENY: any unapproved or future privileged RPC is refused.
                other => Err(self.forbidden(&format!("invoke `{other}`"))),
            };
        }
        // 6. Restricted bots (`AskOutward`, `ReadReport`, or paused): explicit
        // default-deny allowlist of controlled workflow actions.
        match command {
            "sessions.create" => self.refuse_while_paused("start sessions"),
            "runs.create" => {
                self.refuse_while_paused("start runs")?;
                match optional_string(params, "lead") {
                    Some(lead) if resolve_session(&lead).ok().map(|lead| lead.id) != self.session => {
                        Err(self.forbidden_but("lead a run from another session", "Run `terminalx runs create` from the session that is to lead it, without --lead."))
                    }
                    _ => Ok(()),
                }
            }
            "runs.start" => self.refuse_while_paused("start or steer runs"),
            "runs.sendBack" | "runs.widen" | "runs.checkFailed" | "runs.takeOver" => {
                self.refuse_while_paused("start or steer runs")?;
                Err(self.forbidden(&format!("steer runs (`{command}`) without full access")))
            }
            "runs.merge" | "runs.stop" | "runs.finish" | "runs.note" | "runs.skip" | "runs.cleanup" => {
                self.refuse_while_paused("steer or merge runs")?;
                Err(self.forbidden(&format!("mutate or merge runs (`{command}`) without full access")))
            }
            "pipelines.autoMerge" | "pipelines.resolveConflicts" => self.refuse_outward("change how an Autopilot run merges"),
            "pipelines.act" if OUTWARD_SAFE_ACTIONS.contains(&params["action"].as_str().unwrap_or_default()) => Ok(()),
            "pipelines.act" => self.refuse_outward("move an Autopilot run on: it pushes, reviews and merges"),
            "issues.comment" | "issues.create" | "issues.status" | "issues.assign" | "issues.label" => self.refuse_outward("write to an issue"),
            "artifacts.publish" => self.refuse_outward("publish to everyone in an organization"),
            // Held to the bot's access as its local sessions are (PRO-514): how, in `Self::cloud`.
            "cloud.sessions.create" | "cloud.send" | "cloud.resume" => self.refuse_cloud_while_paused(),
            "send" => {
                self.refuse_while_paused("prompt sessions")?;
                let target = resolve_target(&required_string(params, "target")?)?;
                if crate::bots::chat::acting_bot(&target.session).as_deref() == Some(bot) {
                    Ok(())
                } else {
                    Err(self.forbidden_but("prompt a session that does not work for the same bot", "To reach another bot, use `terminalx bots tell --to BOT --text \"…\"` or hand it the work with `terminalx bots handoff`. For work of your own, start a session (`terminalx sessions create`). A session of your owner's is theirs: tell them in this chat."))
                }
            }
            "review.answer" => {
                self.refuse_while_paused("answer review notes")?;
                Err(self.forbidden_but("answer review notes without full access", "Answer in this chat, naming the file and line of each note."))
            }
            "review.comment" => {
                self.refuse_while_paused("post review comments")?;
                Err(self.forbidden_but("post review comments without full access", "Say the comments in this chat, with file and line, for your owner to post."))
            }
            "mcp.memory_write" | "mcp.memory_delete" => {
                self.refuse_while_paused("modify shared project memory")?;
                Err(self.forbidden_but("modify shared project memory without full access", "Keep it in your own notes with `terminalx bots memory add`, or tell your owner what the project should remember."))
            }
            "workstreams.report.publish" | "workstreams.changelog.append" => {
                self.refuse_while_paused("update workstream reports or changelog")?;
                Err(self.forbidden("update workstream reports or changelog without full access"))
            }
            "pipelines.start" => Err(self.forbidden_but("start an Autopilot run: its sessions could not be held to the bot's access", "Start a session for the work yourself with `terminalx sessions create --project PROJECT --worktree --prompt \"…\"`, or ask your owner to start Autopilot.")),
            _ if command.starts_with("machine.") => {
                Err(self.forbidden("act on another computer: it could not be held to the bot's access"))
            }
            // DEFAULT-DENY for restricted bots (`AskOutward`, `ReadReport`, paused).
            other => Err(self.forbidden(&format!("invoke `{other}`"))),
        }
    }

    /// Default-deny gate for unplaced processes with no controlling terminal of
    /// their own (not the recognised desktop window, e.g. a detached helper
    /// process left behind with `setsid`, S-16).
    fn gate_unplaced(&self, command: &str, params: &Value) -> Result<(), ControlError> {
        let portfolio_mutation = is_portfolio_mutation(command);
        let new_portfolio_mutation = is_new_portfolio_mutation(command);
        // Never grant the human authorization path for Portfolio mutations to an
        // unplaced detached process without a verified controlling terminal or
        // scoped tab capability. On Windows (where `own_terminal` is unavailable),
        // enforce fail-closed on new Portfolio mutations while preserving existing
        // human CLI `sessions.pin`/`unpin`/`status` behavior.
        #[cfg(unix)]
        let unverified_detached = portfolio_mutation && self.unplaced_without_terminal();
        #[cfg(not(unix))]
        let unverified_detached =
            new_portfolio_mutation && self.placed.is_none() && self.cap.is_none() && self.peer.is_some();
        let _ = new_portfolio_mutation;
        if unverified_detached {
            return Err(ControlError::new(
                "person_required",
                format!("`{command}` came from an unplaced process without a verified terminal or tab capability, so it is refused."),
                Some("Run it in a terminal of your own, in TerminalX, or via a tab's scoped capability.".into()),
            ));
        }
        if !crate::bots::containment_active() || !self.unplaced_without_terminal() {
            return Ok(());
        }
        // Always allow verified read-only commands and pausing bots.
        if READ_ONLY_COMMANDS.contains(&command)
            || matches!(command, "bots.pause" | "bots.pauseAll")
            || (command == "pipelines.act" && OUTWARD_SAFE_ACTIONS.contains(&params["action"].as_str().unwrap_or_default()))
        {
            return Ok(());
        }
        // Privileged surfaces are denied by default for unplaced non-window,
        // non-terminal callers whenever Bots is enabled.
        let privileged_surface = portfolio_mutation
            || command == "local_vm.request"
            || (crate::local_runtime::window::supported(command) && !crate::local_runtime::window::read_only(command))
            || matches!(
                command,
                "permissions.allow"
                    | "permissions.deny"
                    | "projects.add"
                    | "projects.remove"
                    | "sessions.pin"
                    | "sessions.unpin"
                    | "sessions.status"
                    | "sessions.stop"
                    | "sessions.archive"
                    | "sessions.unarchive"
                    | "worktrees.delete"
                    | "worktrees.rename"
                    | "runs.merge"
                    | "runs.stop"
                    | "runs.cleanup"
                    | "vm.start"
                    | "vm.stop"
                    | "vm.call"
                    | "vm.tools"
                    | "vm.screenshot"
                    | "automations.create"
                    | "automations.update"
                    | "automations.setEnabled"
                    | "automations.run"
                    | "automations.delete"
            );
        if matches!(command, "bots.resume" | "bots.resumeAll") {
            return Err(ControlError::new(
                "person_required",
                "Only a person may resume a bot, and this command came from a process outside every TerminalX pane with no terminal of its own.",
                Some("Run it in a terminal of your own, or resume the bot in TerminalX.".into()),
            ));
        }
        let paused = crate::store::bots::snapshot()
            .map(|snapshot| snapshot.bots.iter().any(|bot| bot.paused.is_some()))
            .unwrap_or(true);
        if paused {
            return Err(ControlError::new(
                "bot_paused",
                "A bot is paused, and this command came from a process outside every TerminalX pane with no terminal of its own, so it may be the bot's: it starts no work until the bots are resumed.",
                Some("Run it in a terminal of your own or a TerminalX tab, or resume the paused bots in TerminalX first.".into()),
            ));
        }
        if privileged_surface {
            return Err(ControlError::new(
                "person_required",
                format!("`{command}` came from an unplaced process with no terminal of its own that is not the TerminalX window, so it is refused while Bots is on."),
                Some("Run it in a terminal of your own or from the TerminalX window.".into()),
            ));
        }
        Ok(())
    }

    /// A run steered by a restricted bot's session is one its lead works for the
    /// same bot; a Full-access unpaused bot may steer any run to unblock or take
    /// over stuck work. A caller that was gone, or could not be placed, steers
    /// none (PRO-489).
    fn may_steer(&self, run: &crate::orchestration::Run) -> Result<(), ControlError> {
        self.refuse_gone()?;
        let Some(bot) = self.bot.as_deref() else { return Ok(()) };
        let lead = index::get(&run.lead.session_id).ok();
        if lead.as_ref().and_then(crate::bots::chat::acting_bot).as_deref() == Some(bot) {
            Ok(())
        } else {
            Err(self.forbidden("steer a run whose lead does not work for the same bot"))
        }
    }
}

/// The parameter with which a server with full control (`terminalx mcp --full`) marks each request it sends.
pub(crate) const FULL_CONTROL: &str = "fullControl";

/// Whether this runtime started process `pid` or what it came from: a
/// terminal, an agent of a chat, or anything of theirs. What a terminal let go
/// is told too, on every system. What a chat's agent let go is told on macOS,
/// and on Linux where TerminalX runs in a systemd unit of its own; elsewhere
/// nothing the system keeps leads back to the agent.
fn runs_below_this_app(pid: i32) -> bool {
    use crate::serve_cli::consent;
    #[cfg(windows)]
    let Ok(pid) = u32::try_from(pid) else { return true };
    #[cfg(windows)]
    let runtime = std::process::id();
    // SAFETY: getpid has no preconditions.
    #[cfg(unix)]
    let runtime = unsafe { libc::getpid() };
    consent::judge(pid, runtime, &consent::runtime_terminals(runtime)).is_some() || consent::left_behind_by(runtime, pid)
}

/// Whether process `pid` still runs. One that has gone can no longer be placed.
fn process_runs(pid: i32) -> bool {
    #[cfg(unix)]
    return crate::serve_cli::consent::alive(pid);
    #[cfg(windows)]
    return u32::try_from(pid).is_ok_and(crate::win::process::is_running);
}

/// A command whose sender had exited, or could no longer be read, when it was looked at.
fn gone() -> ControlError {
    ControlError::new(
        "person_required",
        "The process that sent this had exited before TerminalX could tell where it runs, so it is not done while Bots is on.",
        Some("Run the command again and let it wait for its answer.".into()),
    )
}

/// The `pipelines.act` actions that send nothing anywhere: a bot may stop a
/// pipeline, or have it look at its pull request again, whatever its access.
const OUTWARD_SAFE_ACTIONS: &[&str] = &["stop", "refresh"];

/// [`person_terminal`] for a caller: a test stands in for a person at a terminal, which CI has none of.
fn is_new_portfolio_mutation(command: &str) -> bool {
    matches!(
        command,
        "sections.manage"
            | "workstreams.report.publish"
            | "workstreams.changelog.append"
            | "workstreams.portfolioManager.set"
    )
}

fn is_portfolio_mutation(command: &str) -> bool {
    is_new_portfolio_mutation(command)
        || matches!(command, "sessions.pin" | "sessions.unpin" | "sessions.status")
}

#[cfg(unix)]
fn own_terminal(pid: i32) -> bool {
    #[cfg(test)]
    if TEST_OWN_TERMINAL.with(std::cell::Cell::get) {
        return true;
    }
    person_terminal(pid)
}

/// Whether `pid` has a controlling terminal of its own: one, and not one of
/// the runtime's, nor in a session one of its shells leads (`consent::judge`).
#[cfg(unix)]
fn person_terminal(pid: i32) -> bool {
    use crate::serve_cli::consent;
    // SAFETY: getpid has no preconditions.
    let runtime = unsafe { libc::getpid() };
    consent::controlling_terminal(pid).is_some() && consent::judge(pid, runtime, &consent::runtime_terminals(runtime)).is_none()
}

fn parent_of_new_session(parent: Option<&str>, no_parent: bool, caller: &Value) -> Result<Option<index::ParentRef>, ControlError> {
    if no_parent {
        return match parent {
            Some(_) => Err(ControlError::invalid("--parent and --no-parent are mutually exclusive.")),
            None => Ok(None),
        };
    }
    let calling = caller["session"].as_str().and_then(|id| index::get(id).ok());
    let session = match parent.map(str::trim) {
        Some("") => return Err(ControlError::invalid("--parent needs a session.")),
        Some(selector) => resolve_session(selector).map_err(|error| match error.code.as_str() {
            "not_found" => ControlError::new(
                "parent_not_found",
                format!("No session matches --parent {selector}."),
                Some("Use a session id from `terminalx sessions list --json`, or --no-parent to record none.".into()),
            ),
            _ => error,
        })?,
        None => match calling.clone() {
            Some(session) => session,
            None => return Ok(None),
        },
    };
    // The tab is the caller's own: `--parent` naming another session says
    // nothing of which of its tabs asked.
    let tab_id = calling.filter(|calling| calling.id == session.id)
        .and_then(|_| caller["tab"].as_str())
        .filter(|tab| session.tab(tab).is_some())
        .map(str::to_owned);
    Ok(Some(index::ParentRef { session_id: session.id, tab_id }))
}

/// The lead `--children-of` names.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Lead {
    session_id: String,
    title: Option<String>,
    /// False once the lead was deleted: its workers still name it.
    exists: bool,
}

/// A session by id or the start of one, as everywhere else; or the full id
/// of a lead that is gone, which the sessions it started still record.
fn resolve_lead(sessions: &[SessionEntry], selector: &str) -> Result<Lead, ControlError> {
    match resolve_session(selector) {
        Ok(session) => Ok(Lead { session_id: session.id, title: Some(session.title), exists: true }),
        Err(error) if error.code == "not_found" && sessions.iter().any(|session| session.started_by(selector)) => {
            Ok(Lead { session_id: selector.to_owned(), title: None, exists: false })
        }
        Err(error) => Err(error),
    }
}

/// A person-added agent that may not start (not approved as it is, changed
/// since, or the switch off) is refused before any session or worktree is
/// made, with the reason the launch would give.
fn refuse_unapproved_custom_agent(agent: &str) -> Result<(), ControlError> {
    if !matches!(crate::harness::HarnessId::parse(agent), crate::harness::HarnessId::Custom(_)) {
        return Ok(());
    }
    let settings = crate::store::settings::load();
    crate::harness::custom::approved(&settings, agent).map(|_| ()).map_err(|why| {
        ControlError::new("agent_not_approved", why.to_string(), Some("Approve it in Settings → Agents.".into()))
    })
}

/// The session whose agent sent a command: the one its tab token names, or
/// the one whose agent tab the kernel placed the sending process in. Never
/// what the request says. A session's own terminal is not its agent.
fn caller_agent_session(caller: &Caller) -> Option<String> {
    caller.cap.as_ref().map(|cap| cap.session_id.clone()).or_else(|| {
        let placed = caller.placed.as_ref()?;
        placed.tab.as_ref()?;
        placed.session.clone()
    })
}

/// Who sent a command, as far as the runtime can tell: never what the request says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sender<'a> {
    /// A person: a call inside the app, or a process with no tab's token
    /// that is not placed in an agent tab, a person's own terminal included.
    Person,
    /// The agent of this session: its tab token says so, or the kernel placed it in the tab.
    Agent(&'a str),
}

impl<'a> Sender<'a> {
    fn of(agent: Option<&'a str>) -> Self {
        agent.map_or(Self::Person, Self::Agent)
    }

    /// The session whose agent sent it, if an agent did.
    fn agent(self) -> Option<&'a str> {
        match self {
            Self::Person => None,
            Self::Agent(own) => Some(own),
        }
    }
}

/// The [`Sender`] check for a call that would stop, close, remove or delete
/// `ids`: a person may; an agent, never its own session.
fn refuse_sender_on(sender: Sender<'_>, ids: &[String], what: &str) -> Result<(), ControlError> {
    match sender {
        Sender::Agent(own) if ids.iter().any(|id| id == own) => Err(ControlError::new(
            "forbidden",
            format!("An agent cannot {what}: one of them is its own session, which it is working in."),
            Some("Leave it to the person, or name other sessions only.".into()),
        )),
        Sender::Person | Sender::Agent(_) => Ok(()),
    }
}

/// The worker sessions of a run.
fn run_workers(run: &crate::orchestration::Run) -> Vec<String> {
    run.pieces.iter().filter_map(|piece| piece.worker.as_ref().map(|worker| worker.session_id.clone())).collect()
}

/// What a runtime call stops, closes, removes or deletes.
enum Reach {
    /// No session: the call is a read, or changes nothing of that kind.
    Nothing,
    /// These sessions.
    Sessions(Vec<String>),
    /// Sessions that cannot be told before it runs.
    Unknown,
}

/// What `command` (a `runtime.session.*` or `runtime.pty.*` call) would
/// stop, close, remove or delete.
fn runtime_reach(manager: &SessionManager, command: &str, params: &Value) -> Reach {
    let named = |params: &Value| params["sessionId"].as_str().map_or(Reach::Unknown, |id| Reach::Sessions(vec![id.to_owned()]));
    let operation = params["operation"].as_str().unwrap_or_default();
    let inner = &params["params"];
    if let Some(method) = command.strip_prefix("runtime.session.") {
        return match method {
            "deleteSession" | "closeTab" | "stop" | "interrupt" | "removeDirectory" | "resetChat" | "cancelQueued" => named(params),
            "workspaceSetup" if operation == "stop" => named(params),
            "resourceKill" => pane_reach(params["paneId"].as_str()),
            // An automation's runs are its own sessions: which ones run cannot be told here.
            "automationDelete" => Reach::Unknown,
            "swarm" if operation == "killWorker" => swarm_worker_reach(manager, inner),
            "orchestration" if matches!(operation, "stop" | "skip" | "merge" | "finish" | "takeOver") => {
                match inner["id"].as_str().map(crate::orchestration::store::get) {
                    Some(Ok(run)) => Reach::Sessions(run_workers(&run)),
                    _ => Reach::Unknown,
                }
            }
            // Only `refresh` moves no pipeline on; any other action may stop or merge its session's work.
            "pipeline" if operation == "act" && inner["action"].as_str() != Some("refresh") => Reach::Unknown,
            "workspace" => match operation {
                "removeWorkspace" => match inner["path"].as_str().map(|path| crate::session_ops::sessions_in_workspace(Path::new(path))) {
                    Some(Ok(held)) => Reach::Sessions(held.into_iter().map(|session| session.id).collect()),
                    _ => Reach::Unknown,
                },
                "restoreWorkspace" | "quickCwd" | "quickMove" | "relocate" => named(inner),
                "remove" | "removeLeftovers" | "mergedSweep" | "reclaimArchivedSwarms" => Reach::Unknown,
                _ => Reach::Nothing,
            },
            _ => Reach::Nothing,
        };
    }
    match command.strip_prefix("runtime.pty.") {
        Some("kill") => pane_reach(params["id"].as_str()),
        _ => Reach::Nothing,
    }
}

/// The session a pane belongs to: a session's shell, or one of its tabs'.
fn pane_reach(pane: Option<&str>) -> Reach {
    let Some(pane) = pane else { return Reach::Unknown };
    if let Some(session) = crate::pty::shell_session(pane) {
        return Reach::Sessions(vec![session.to_owned()]);
    }
    match index::stored() {
        Ok(sessions) => sessions
            .iter()
            .find(|session| session.tabs.iter().any(|tab| tab.pane_id() == pane))
            .map_or(Reach::Unknown, |session| Reach::Sessions(vec![session.id.clone()])),
        Err(_) => Reach::Unknown,
    }
}

/// The session of the swarm worker a `killWorker` names. One bound to no tab runs nothing.
fn swarm_worker_reach(manager: &SessionManager, params: &Value) -> Reach {
    let (Some(swarm), Some(name)) = (params["swarmId"].as_str(), params["name"].as_str()) else { return Reach::Unknown };
    let handle = crate::swarm_board::normalize_handle(name);
    match manager.swarm_host().manager().get_member(swarm, &handle) {
        Ok(Some(member)) => Reach::Sessions(member.session_id.into_iter().collect()),
        Ok(None) | Err(_) => Reach::Nothing,
    }
}

/// A `runtime.session.*` or `runtime.pty.*` call that stops, closes, removes
/// or deletes a session, held to who sent it ([`refuse_sender_on`]). One
/// whose sessions cannot be told is a person's alone: an agent may not.
fn refuse_runtime_sender(manager: &SessionManager, command: &str, params: &Value, sender: Sender<'_>) -> Result<(), ControlError> {
    if sender == Sender::Person {
        return Ok(());
    }
    let what = format!("run `{command}` on these sessions");
    match runtime_reach(manager, command, params) {
        Reach::Nothing => Ok(()),
        Reach::Sessions(ids) => refuse_sender_on(sender, &ids, &what),
        Reach::Unknown => Err(ControlError::new(
            "person_required",
            format!("Only a person may run `{command}` here: which sessions it would stop or remove cannot be told before it runs, and this call came from an agent."),
            Some("Leave it to the person.".into()),
        )),
    }
}

/// Who archives (or brings back) `ids`: an agent is not a person, so what it
/// archives is not set aside on purpose, and its own session, which is
/// working on the call, is never archived by it.
fn archive_actor(agent: Option<&str>, ids: &[String], archived: bool) -> Result<crate::session_archive::By, ControlError> {
    let Some(own) = agent else { return Ok(crate::session_archive::By::Person) };
    if archived && ids.iter().any(|id| id == own) {
        return Err(ControlError::new(
            "forbidden",
            "An agent cannot archive its own session while it is working in it.",
            Some("Leave it to the person, or archive the other sessions only.".into()),
        ));
    }
    Ok(crate::session_archive::By::Agent)
}

/// `send` from a tab's agent to that same tab is refused: the prompt would
/// wait behind the turn that sent it. Who asks is the authenticated tab token,
/// or where the kernel placed the process, never what the request says. A
/// target that cannot be resolved is left for `send` to report.
fn refuse_prompting_itself(caller: &Caller, params: &Value) -> Result<(), ControlError> {
    let own = match (&caller.cap, &caller.placed) {
        (Some(cap), _) => Some((cap.session_id.clone(), cap.tab_id.clone())),
        (None, Some(placed)) => placed.session.clone().zip(placed.tab.clone()),
        (None, None) => None,
    };
    let Some((session, tab)) = own else { return Ok(()) };
    let Some(selector) = optional_string(params, "target") else { return Ok(()) };
    match resolve_target(&selector) {
        Ok(target) if target.session.id == session && target.tab.id == tab => Err(ControlError::new(
            "forbidden",
            "A tab cannot send a prompt to itself: it would wait behind the turn that sent it.",
            Some("Send it to another session's tab, or start a new session.".into()),
        )),
        _ => Ok(()),
    }
}

/// How many prompts two sessions may send each other, both ways, within
/// [`PROMPT_LOOP_WINDOW`] before the next is refused as a loop.
const PROMPT_LOOP_LIMIT: usize = 30;
const PROMPT_LOOP_WINDOW: Duration = Duration::from_secs(10 * 60);
/// How many prompts one session's agent may send to other sessions, to any
/// of them, within [`PROMPT_LOOP_WINDOW`]. A ring (A to B to C to A) is one
/// way between each pair, so only this stops it; a lead fanning work out to
/// its helpers stays far below it.
const PROMPT_RATE_LIMIT: usize = 200;

/// Prompts sessions' agents sent each other lately, to stop two sessions
/// prompting each other back and forth without end. Prompts that only go
/// one way (a lead and its helpers) are never a loop.
#[derive(Default)]
struct PromptLoops {
    sent: Vec<(String, String, Instant)>,
}

impl PromptLoops {
    #[cfg(test)]
    fn admit(&mut self, from: &str, to: &str, now: Instant) -> Result<(), ControlError> {
        self.check(from, to, now)?;
        self.record(from, to, now);
        Ok(())
    }

    fn record(&mut self, from: &str, to: &str, now: Instant) {
        self.sent.push((from.to_string(), to.to_string(), now));
    }

    fn check(&mut self, from: &str, to: &str, now: Instant) -> Result<(), ControlError> {
        self.sent.retain(|(_, _, at)| now.saturating_duration_since(*at) < PROMPT_LOOP_WINDOW);
        let pair = |a: &str, b: &str| (a == from && b == to) || (a == to && b == from);
        let between: Vec<&(String, String, Instant)> = self.sent.iter().filter(|(a, b, _)| pair(a.as_str(), b.as_str())).collect();
        let back = between.iter().any(|(a, _, _)| a.as_str() == to);
        if back && between.len() >= PROMPT_LOOP_LIMIT {
            return Err(ControlError::new(
                "prompt_loop",
                format!("These two sessions prompted each other {} times in the last {} minutes; this prompt is not sent.", between.len(), PROMPT_LOOP_WINDOW.as_secs() / 60),
                Some("Stop the back-and-forth: finish the work in one session, or ask the person.".into()),
            ));
        }
        let own = self.sent.iter().filter(|(a, _, _)| a.as_str() == from).count();
        if own >= PROMPT_RATE_LIMIT {
            return Err(ControlError::new(
                "prompt_rate",
                format!("This session's agent sent {own} prompts to other sessions in the last {} minutes; this prompt is not sent.", PROMPT_LOOP_WINDOW.as_secs() / 60),
                Some("Wait for the replies, or ask the person.".into()),
            ));
        }
        Ok(())
    }
}

static PROMPT_LOOPS: std::sync::LazyLock<std::sync::Mutex<PromptLoops>> = std::sync::LazyLock::new(Default::default);

/// `send` from one session's agent to another's is refused once the two keep
/// prompting each other, or the sender keeps prompting others
/// ([`PromptLoops`]); what it returns is counted once the prompt was sent.
/// Who asks is [`caller_agent_session`], never what the request says.
fn refuse_prompting_loops(agent: Option<&str>, params: &Value) -> Result<Option<(String, String)>, ControlError> {
    let Some(from) = agent else { return Ok(None) };
    let Some(selector) = optional_string(params, "target") else { return Ok(None) };
    let Ok(target) = resolve_target(&selector) else { return Ok(None) };
    PROMPT_LOOPS.lock().unwrap_or_else(|e| e.into_inner()).check(from, &target.session.id, Instant::now())?;
    Ok(Some((from.to_string(), target.session.id)))
}

fn resolve_target(selector: &str) -> Result<Target, ControlError> {
    let sessions = index::stored().map_err(ControlError::internal)?;
    let whole = |session| sessions.whole(session).map_err(ControlError::internal);
    // The tab at `at` of its session, copied with it.
    let on_tab = |session, at: usize| whole(session).map(|session| Target { tab: session.tabs[at].clone(), session });
    if let Some(session) = sessions.iter().find(|session| session.id == selector) {
        return target_from_session(whole(session)?);
    }
    let tabs = || sessions.iter().flat_map(|session| session.tabs.iter().enumerate().map(move |(at, tab)| (session, at, tab)));
    let exact_tabs: Vec<_> = tabs().filter(|(_, _, tab)| tab.id == selector).collect();
    if !exact_tabs.is_empty() {
        let (session, at, _) = unique(exact_tabs, "tab", selector)?;
        return on_tab(session, at);
    }
    let mut matches: Vec<_> = sessions.iter().filter(|session| session.id.starts_with(selector)).map(|session| (session, None)).collect();
    matches.extend(tabs().filter(|(_, _, tab)| tab.id.starts_with(selector)).map(|(session, at, _)| (session, Some(at))));
    match unique(matches, "session or tab", selector)? {
        (session, Some(at)) => on_tab(session, at),
        (session, None) => target_from_session(whole(session)?),
    }
}

fn target_from_session(session: SessionEntry) -> Result<Target, ControlError> {
    let tab_id = session
        .active_tab
        .as_deref()
        .or_else(|| session.tabs.first().map(|tab| tab.id.as_str()))
        .ok_or_else(|| ControlError::not_found("The session has no tabs."))?;
    let tab = session
        .tab(tab_id)
        .cloned()
        .ok_or_else(|| ControlError::not_found("The session's active tab no longer exists."))?;
    Ok(Target { session, tab })
}

/// The agent for a session nobody named one for: the one this person last chose in TerminalX if it can run, or else
/// the first that can.
fn usual_agent(preferences: &std::collections::BTreeMap<String, Value>, offered: &[crate::harness::HarnessInfo]) -> Option<String> {
    let runs = |id: &str| offered.iter().any(|harness| harness.available && harness.id == id);
    preferences
        .get("lastAgent")
        .and_then(Value::as_str)
        .filter(|id| preferences.get("lastAgentChosen").and_then(Value::as_bool) == Some(true) && runs(id))
        .or_else(|| offered.iter().find(|harness| harness.available).map(|harness| harness.id.as_str()))
        .map(str::to_owned)
}

/// Why `wait` returns before its timeout (#668).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitEnd {
    /// A request someone can answer: `permissions list` shows it.
    Permission,
    /// The agent stopped on an error and waits for someone to deal with it.
    Recovery(RecoveryKind),
    /// The agent asks in its own terminal, which `permissions list` does not
    /// show: its own permission prompt, or a CLI started by hand.
    Terminal,
    /// The turn ended.
    Stop,
    /// Nothing is running.
    Stopped,
}

impl WaitEnd {
    fn reason(self) -> &'static str {
        match self {
            Self::Permission => "permission",
            Self::Recovery(_) => "recovery",
            Self::Terminal => "terminal",
            Self::Stop => "stop",
            Self::Stopped => "stopped",
        }
    }

    /// What a wait on several tabs calls it: the reason says which of them.
    fn state(self) -> &'static str {
        match self {
            Self::Permission | Self::Terminal => "needsPermission",
            Self::Recovery(_) => "failed",
            Self::Stop | Self::Stopped => "stopped",
        }
    }
}

/// The same rules as a cloud tab's wait (`settledReason` in cloudControl.ts),
/// on what the local runtime holds. Its status is never behind its
/// transcript, so a tab waiting on neither a request nor an error is waiting
/// on its own terminal.
fn wait_end(view: &WaitView) -> Option<WaitEnd> {
    if view.asks {
        return Some(WaitEnd::Permission);
    }
    if view.goes_on {
        return None;
    }
    if view.status == TabStatus::Waiting {
        return Some(view.recovery.map_or(WaitEnd::Terminal, WaitEnd::Recovery));
    }
    // A prompt behind the turn starts as soon as the turn ends.
    if view.queued && view.running {
        return None;
    }
    match view.status {
        // A chat over pipes leaves no warning for a general failure, and its turn has not ended well for that.
        TabStatus::Completed if view.failed => Some(WaitEnd::Recovery(view.recovery.unwrap_or(RecoveryKind::Failed))),
        TabStatus::Completed => Some(WaitEnd::Stop),
        // A failed turn somebody looked at: the tab rests, and the error it stopped on stands.
        TabStatus::Idle if view.recovery.is_some() => view.recovery.map(WaitEnd::Recovery),
        TabStatus::Idle if !view.running => Some(WaitEnd::Stopped),
        _ => None,
    }
}

/// The turn a tab is in, for `sessions report`: a report an earlier turn
/// ended with is not the answer of one still open. A tab that only sits idle
/// with its agent running is in none.
pub(crate) fn open_turn(view: &WaitView) -> Option<crate::worker_report::OpenTurn> {
    use crate::worker_report::OpenTurn;
    if view.goes_on && !view.asks {
        return Some(OpenTurn::Working);
    }
    if view.asks || view.status == TabStatus::Waiting {
        return Some(OpenTurn::Waiting);
    }
    (view.status == TabStatus::InProgress || (view.queued && view.running)).then_some(OpenTurn::Working)
}

fn tail_has_top_level_user_message(events: &[crate::events::AgentEvent]) -> bool {
    events.iter().any(|event| {
        event.subagent.is_none() && matches!(event.payload, crate::events::Payload::UserMessage { .. })
    })
}

fn turn_carries_report_block(events: &[crate::events::AgentEvent], end: usize) -> bool {
    use crate::events::Payload;
    let has_block = |text: &str| {
        crate::reply_block::last_block(text, crate::worker_report::REPORT_FENCE).is_some()
    };
    let Some((_, last_text)) = crate::reply_block::turn_reply(events, end) else {
        return false;
    };
    if has_block(&last_text) {
        return true;
    }
    events[..end]
        .iter()
        .rev()
        .filter(|event| event.subagent.is_none())
        .take_while(|event| {
            !matches!(
                event.payload,
                Payload::TurnStarted { .. }
                    | Payload::TurnCompleted { .. }
                    | Payload::UserMessage { .. }
            )
        })
        .any(|event| matches!(&event.payload, Payload::AssistantText { text, .. } if has_block(text)))
}

/// Whether a truncated tail slice (`has_more_older == true`) contains the full
/// deciding turn inspected by `worker_report::of_tab` and `worker_report::last_reply`.
fn tail_has_complete_deciding_turn(events: &[crate::events::AgentEvent]) -> bool {
    use crate::events::{Payload, TurnStatus};
    let is_top = |event: &crate::events::AgentEvent| event.subagent.is_none();
    let ends = events
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, event)| is_top(event) && matches!(event.payload, Payload::TurnCompleted { .. }))
        .map(|(index, _)| index);
    for end in ends {
        // `self_started`, `turn_reply`, and `reporting` all stop at the nearest
        // preceding top-level `TurnStarted` or `TurnCompleted`. Without one in
        // `events[..end]`, this turn started before the tail window.
        let bounded_before_end = events[..end].iter().rev().any(|event| {
            is_top(event)
                && matches!(
                    event.payload,
                    Payload::TurnStarted { .. } | Payload::TurnCompleted { .. }
                )
        });
        if !bounded_before_end {
            return false;
        }
        let self_started = events[..end]
            .iter()
            .rev()
            .filter(|event| is_top(event))
            .take_while(|event| !matches!(event.payload, Payload::TurnCompleted { .. }))
            .find_map(|event| match &event.payload {
                Payload::TurnStarted { started_by, .. } => Some(started_by.is_some()),
                _ => None,
            })
            .unwrap_or(false);
        if !self_started {
            return true;
        }
        let ok = matches!(
            events[end].payload,
            Payload::TurnCompleted { status: TurnStatus::Ok, .. }
        );
        if ok && turn_carries_report_block(events, end) {
            return true;
        }
    }
    false
}

fn resolve_permission(
    pending: &[PendingPermission],
    selector: &str,
) -> Result<PendingPermission, ControlError> {
    let exact: Vec<_> = pending
        .iter()
        .filter(|permission| permission.request_id == selector)
        .cloned()
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    }
    unique(
        pending
            .iter()
            .filter(|permission| permission.request_id.starts_with(selector))
            .cloned()
            .collect(),
        "permission request",
        selector,
    )
}

fn unique<T>(matches: Vec<T>, kind: &str, selector: &str) -> Result<T, ControlError> {
    match matches.len() {
        0 => Err(ControlError::not_found(format!(
            "No {kind} matches {selector}."
        ))),
        1 => Ok(matches.into_iter().next().expect("one match")),
        _ => Err(ControlError::ambiguous(format!(
            "More than one {kind} matches {selector}."
        ))),
    }
}

fn required_string(params: &Value, name: &str) -> Result<String, ControlError> {
    optional_string(params, name).ok_or_else(|| ControlError::invalid(format!("Missing {name}.")))
}

fn optional_string(params: &Value, name: &str) -> Option<String> {
    params
        .get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(String::from)
}

fn canonical_or_original(path: &str) -> String {
    crate::paths::canonicalize(path)
        .unwrap_or_else(|_| PathBuf::from(path))
        .to_string_lossy()
        .into_owned()
}

fn workspace_error(error: crate::session_ops::WorkspaceError) -> ControlError {
    match error {
        crate::session_ops::WorkspaceError::InvalidArguments(message) => ControlError::invalid(message),
        crate::session_ops::WorkspaceError::Operation(message) => ControlError::internal(message),
    }
}

/// `--sessions`: the sessions the caller was shown in the worktree, by id or
/// the start of one. `None` when it named none, which is not the same as an
/// empty list: that says the worktree holds no sessions.
fn named_session_ids(params: &Value) -> Result<Option<Vec<String>>, ControlError> {
    let refused = || ControlError::invalid("sessions must be a list of session ids.");
    match params.get("sessions") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                let id = item.as_str().ok_or_else(refused)?.trim();
                if !id.is_empty() {
                    ids.push(id.to_string());
                }
            }
            Ok(Some(ids))
        }
        Some(_) => Err(refused()),
    }
}

/// The sessions in the worktree are not the ones the caller named.
fn sessions_changed(message: String, worktree: &str) -> ControlError {
    ControlError::new(
        "sessions_changed",
        message,
        Some(format!("Nothing was removed. Check terminalx sessions list --worktree {worktree}, then name exactly the sessions it lists with --sessions.")),
    )
}

fn resolve_worktree(params: &Value) -> Result<(projects::Project, crate::workspaces::WorkspaceEntry), ControlError> {
    let selector = required_string(params, "worktree")?;
    let projects = selected_projects(optional_string(params, "project"))?;
    // Fast O(1) direct lookup when the caller passed an exact path (contains a
    // path separator, so it cannot match any workspace's folder `name`).
    if selector.contains(std::path::MAIN_SEPARATOR) || selector.contains('/') {
        let mut exact = Vec::new();
        let selector_path = Path::new(&selector);
        for project in &projects {
            if let Some(worktree) = crate::workspaces::find_entry_by_path(Path::new(&project.path), selector_path)
                .map_err(ControlError::internal)?
            {
                if worktree.path == selector {
                    exact.push((project.clone(), worktree));
                }
            }
        }
        if !exact.is_empty() {
            return unique(exact, "worktree", &selector);
        }
    }
    let mut candidates = Vec::new();
    for project in projects {
        for worktree in
            crate::workspaces::list_entries(Path::new(&project.path)).map_err(ControlError::internal)?
        {
            candidates.push((project.clone(), worktree));
        }
    }
    let exact: Vec<_> = candidates
        .iter()
        .filter(|(_, worktree)| worktree.path == selector || worktree.name == selector)
        .cloned()
        .collect();
    let matches = if exact.is_empty() {
        candidates
            .into_iter()
            .filter(|(_, worktree)| worktree.path.contains(&selector))
            .collect()
    } else {
        exact
    };
    let (project, worktree) = unique(matches, "worktree", &selector)?;
    Ok((project, worktree))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn local_vm_requests_belong_to_the_persistent_owner_and_stop_refusal_preserves_attachment() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let params=json!({"method":"state","params":{}});
        assert!(service.execute("local_vm.request",params.clone(),"test").is_err());
        let life=crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let lease=life.command("runtime.attach",json!({"protocol":1})).unwrap();
        let service=service.with_local_lifetime(life.clone());
        assert!(service.execute("local_vm.request",params.clone(),"test").is_err());
        assert!(service.execute("status",json!({}),"test").unwrap().get("localVm").is_none());
        assert!(service.execute("runtime.liveness",json!({}),"test").unwrap().get("localVm").is_none());
        let service=service.with_vm_controller();
        assert_eq!(service.execute("status",json!({}),"test").unwrap()["localVm"]["protocol"],1);
        // The desktop pins the capability from liveness, so both answers agree.
        assert_eq!(service.execute("runtime.liveness",json!({}),"test").unwrap()["localVm"],service.execute("status",json!({}),"test").unwrap()["localVm"]);
        assert_eq!(service.execute("status",json!({}),"test").unwrap()["localVm"]["reconciliationProtocol"],crate::local_vm::provisioning::PROTOCOL);
        assert_eq!(service.execute("local_vm.request",params,"test").unwrap()["enabled"],false);
        let journal=crate::local_vm::host::journal().unwrap();
        let env=journal.enroll("held guest","local:test").unwrap();
        journal.transaction(|state| {state.environments.get_mut(&env.id).unwrap().manual_control=true; Ok(())}).unwrap();
        let stop=json!({"epoch":life.status()["epoch"]});
        assert_eq!(service.execute("runtime.stopAll",stop.clone(),"test").unwrap_err().code,"local_vm_unresolved");
        assert!(!life.is_stopping());
        assert!(life.command("runtime.heartbeat",lease).is_ok());
        assert!(life.enter().is_ok());
        journal.transaction(|state| {state.environments.get_mut(&env.id).unwrap().manual_control=false; Ok(())}).unwrap();
        service.execute("runtime.stopAll",stop,"test").unwrap();
        assert!(life.is_stopping());
        assert!(crate::local_vm::supervisor::admit(&life).is_err());
    }

    /// PRO-158: a team artifact publish names only the tab that was proved.
    #[test]
    fn an_artifact_publish_carries_only_a_proved_caller() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let root = tempfile::tempdir().unwrap();
        let session = crate::session_ops::create_session_entry(
            serde_json::from_value(json!({"projectPath": root.path(), "useWorktree": false, "tab": {"harness": "codex"}})).unwrap(),
        ).unwrap();
        index::update_session(&session.id, |stored| { *stored = session.clone(); Ok(()) }).unwrap();
        let tab = session.tabs[0].id.clone();
        service.manager.install_review_test_cli(&session.id, &tab, "launch-secret");
        let claim = json!({"session": session.id, "tab": tab});
        // A claim with no secret, a wrong one, or a proof written by the caller itself proves nothing.
        for params in [
            json!({"path": "/x.md", "caller": claim}),
            json!({"path": "/x.md", "caller": claim, "hookToken": "forged"}),
            json!({"path": "/x.md", "caller": claim, "provedCaller": claim}),
        ] {
            let proved = service.with_proved_caller(params);
            assert_eq!(proved["provedCaller"], Value::Null, "{proved}");
            assert!(proved.get("caller").is_none(), "the unproved claim is dropped: {proved}");
        }
        // The tab's own launch secret proves it.
        let proved = service.with_proved_caller(json!({"path": "/x.md", "caller": claim, "hookToken": "launch-secret"}));
        assert_eq!(proved["provedCaller"], claim);
    }

    pub(super) fn headless_service() -> (ControlService, Arc<crate::sink::BroadcastSink>) {
        // Room for every event a test reads back: a subscriber that lags reads none.
        let sink = Arc::new(crate::sink::BroadcastSink::new(256));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let manager = SessionManager::new(
            sink.clone(), Arc::new(crate::sink::NoObserver),
            Arc::new(crate::harness::host::Host::new()), Arc::new(crate::pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), endpoint.clone(),
        );
        (ControlService::headless(sink.clone(), manager, endpoint, "test".into()), sink)
    }

    /// A process this one has nothing to do with.
    fn an_app_outside() -> i32 {
        #[cfg(target_os = "macos")]
        return crate::serve_cli::consent::tests::started_by_the_system()[0];
        #[cfg(windows)]
        return crate::win::process::processes().unwrap().into_iter().find(|entry| entry.pid == std::process::id()).unwrap().parent as i32;
        // The tests themselves may run in a TerminalX tab: not their own parent, then, but the first process.
        #[cfg(not(any(target_os = "macos", windows)))]
        return 1;
    }

    #[test]
    fn a_server_with_full_control_gets_nothing_below_this_app_and_its_answer_outside_it() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let ask = |pid: i32, params: Value| {
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
            let response = service.handle(ControlRequest { id: "r".into(), token: String::new(), command: "projects.list".into(), params });
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
            response.error.map(|error| error.code)
        };
        let marked = || json!({ FULL_CONTROL: true });
        assert_eq!(ask(an_app_outside(), marked()), None);
        // Started as the agent of a chat is: by the runtime itself, in no terminal, and listed nowhere.
        let (program, args): (_, &[&str]) = if cfg!(windows) { ("ping", &["-n", "60", "127.0.0.1"]) } else { ("sleep", &["60"]) };
        let mut process = std::process::Command::new(program).args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).spawn().unwrap();
        let pid = process.id() as i32;
        assert_eq!(ask(pid, marked()).as_deref(), Some("forbidden"));
        assert_eq!(ask(pid, json!({})), None, "what is not such a server is held to its own limits, as before");
        process.kill().unwrap();
        process.wait().unwrap();
        assert_eq!(ask(pid, marked()).as_deref(), Some("forbidden"), "one that is gone cannot be placed");
    }

    #[cfg(unix)]
    #[test]
    fn computer_selection_routes_require_owner_exact_conversation_and_supported_target() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let entry: SessionEntry = serde_json::from_value(json!({
            "id":"selection-session", "projectPath":"/fixture", "cwd":"/fixture", "title":"Fixture", "created":"now", "modified":"now",
            "tabs":[{"id":"selection-tab","harness":"codex","created":"now","unrelated":"preserved"}]
        })).unwrap();
        index::update(|entries| { entries.push(entry.clone()); Ok(()) }).unwrap();
        let params = json!({"sessionId":entry.id,"tabId":"selection-tab","conversation":null,"target":null});
        let select = |params: Value| json!({"method":"computer.select","params":params});
        assert!(service.execute("local_vm.request",select(params.clone()),"test").is_err());
        let life = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let _lease = life.command("runtime.attach",json!({"protocol":1})).unwrap();
        let service = service.with_local_lifetime(life).with_vm_controller();
        assert_eq!(service.execute("local_vm.request",select(params.clone()),"test").unwrap()["target"], Value::Null);
        assert_eq!(index::get(&entry.id).unwrap().tabs[0].unknown["unrelated"], "preserved");
        let mut stale = params.clone(); stale["conversation"] = json!("another-conversation");
        assert!(service.execute("local_vm.request",select(stale),"test").is_err());
        let mut incompatible = params.clone(); incompatible["target"] = json!({"kind":"macosGuest","environmentId":"guest","generation":"generation"});
        assert!(service.execute("local_vm.request",select(incompatible),"test").is_err());
        let mut missing = params.clone(); missing.as_object_mut().unwrap().remove("target");
        assert!(service.execute("local_vm.request",select(missing),"test").is_err());
        let read = json!({"method":"computer.selection","params":params});
        assert_eq!(service.execute("local_vm.request",read,"test").unwrap()["version"], 1);
        // Malformed and incompatible OS targets fail before probing Docker/Podman.
        for command in ["vm.call", "vm.tools", "vm.screenshot"] {
            assert!(service.execute(command,json!({"target":"terminalx-computer"}),"test").is_err());
            assert!(service.execute(command,json!({"target":{"kind":"macosGuest","environmentId":"guest","generation":"g"}}),"test").is_err());
        }
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn an_issue_command_finds_its_project_by_name_by_its_session_or_by_where_it_runs() {
        use crate::issue_control::Caller;
        let _home = crate::store::temp_home();
        let (dir, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let second = projects::add(other.path().to_str().unwrap()).unwrap();
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let nobody = Caller { session: None, cwd: None };
        assert_eq!(issue_project(&json!({"project": second.name}), &nobody).unwrap().path, second.path);
        let in_session = Caller { session: Some(session.id.clone()), cwd: Some(second.path.clone()) };
        assert_eq!(issue_project(&json!({}), &in_session).unwrap().path, project.path, "the session wins over the directory");
        let sub = dir.path().join("src");
        std::fs::create_dir(&sub).unwrap();
        let in_folder = Caller { session: None, cwd: Some(sub.to_string_lossy().into_owned()) };
        assert_eq!(issue_project(&json!({}), &in_folder).unwrap().path, project.path);
        let elsewhere = Caller { session: None, cwd: Some("/".into()) };
        assert!(issue_project(&json!({}), &elsewhere).unwrap_err().message.contains("Pass --project"));
        // A GitHub URL into another repository is refused rather than read as this one's number.
        assert!(refuse_other_repository(&project.path, "https://github.com/acme/api/issues/12").unwrap_err().message.contains("That issue is in acme/api"));
        refuse_other_repository(&project.path, "#12").unwrap();
    }

    #[test]
    fn quick_chats_are_listed_with_their_kind_and_never_under_a_project() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let ordinary = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        // Pointed at the project's own folder: still not one of the project's sessions.
        let quick = crate::session_ops::create_quick_chat_entry(crate::session_ops::NewQuickChat {
            parent: None,
            section_id: None,
            title: Some("Quick question".into()), cwd: Some(project.path.clone()), tab: None,
        }).unwrap();
        let (service, _sink) = headless_service();

        let all = service.execute("sessions.list", json!({}), "r1").unwrap();
        let listed = all["sessions"].as_array().unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().find(|s| s["id"] == ordinary.id.as_str()).unwrap().get("kind").is_none(), "an ordinary session reads as it always did");
        assert_eq!(listed.iter().find(|s| s["id"] == quick.id.as_str()).unwrap()["kind"], "quick");

        let only_quick = service.execute("sessions.list", json!({"quick": true}), "r2").unwrap();
        assert_eq!(only_quick["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect::<Vec<_>>(), vec![quick.id.as_str()]);
        let of_project = service.execute("sessions.list", json!({"project": project.path}), "r3").unwrap();
        assert_eq!(of_project["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect::<Vec<_>>(), vec![ordinary.id.as_str()]);
        assert_eq!(service.execute("sessions.list", json!({"project": project.path, "quick": true}), "r4").unwrap_err().code, "invalid_arguments");
        // A quick chat is shown and renamed like any session.
        assert_eq!(service.execute("sessions.show", json!({"session": quick.id}), "r5").unwrap()["kind"], "quick");
        assert_eq!(service.execute("sessions.rename", json!({"session": quick.id, "title": "Renamed"}), "r6").unwrap()["session"]["title"], "Renamed");
    }

    /// `terminalx sessions archive|unarchive` run the app's own archive, so
    /// the sidebar hears of each session at once; `list --archived` lists
    /// what the sidebar keeps under Show archived (#718).
    #[test]
    fn a_sessions_report_is_read_from_its_tabs_last_turn_and_a_worker_is_recorded_as_owing_one() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "worker", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let tab = session.tabs[0].id.clone();
        let (service, _sink) = headless_service();
        let log = crate::store::log_path(&session.id, &tab).unwrap();
        let mut seq = 0;
        let mut say = |payload: Value| {
            seq += 1;
            let event = json!({"id": format!("e{seq}"), "sessionId": session.id, "tabId": tab, "harness": "codex", "seq": seq, "ts": "2026-11-10T10:00:00.000Z", "payload": payload});
            crate::store::append_line(&log, &event.to_string()).unwrap();
        };

        // Nothing said yet: missing, by the session's id or the start of it, or by its tab.
        let report = service.execute("sessions.report", json!({"session": &session.id[..session.id.len() - 2]}), "r1").unwrap();
        assert_eq!((report["status"].as_str(), report["reason"].as_str(), report["sessionId"].as_str(), report["tabId"].as_str()), (Some("missing"), Some("noTurn"), Some(session.id.as_str()), Some(tab.as_str())));

        say(json!({"type": "user_message", "text": "Audit the handlers."}));
        say(json!({"type": "turn_started"}));
        say(json!({"type": "assistant_text", "text": "Audited.\n\n```terminalx-report\n{\"status\":\"done\",\"result\":\"Every handler checks the token.\",\"couldNotRead\":[\"vendor/closed.bin\"]}\n```"}));
        say(json!({"type": "turn_completed", "status": "ok"}));
        let report = service.execute("sessions.report", json!({"session": tab}), "r2").unwrap();
        assert_eq!((report["status"].as_str(), report["result"].as_str(), report["noEvidence"].as_bool(), report["seq"].as_u64()), (Some("done"), Some("Every handler checks the token."), Some(true), Some(3)));
        assert_eq!((&report["couldNotRead"], &report["changed"], report["sessionId"].as_str()), (&json!(["vendor/closed.bin"]), &Value::Null, Some(session.id.as_str())));

        say(json!({"type": "user_message", "text": "And the admin ones?"}));
        say(json!({"type": "turn_started"}));
        say(json!({"type": "assistant_text", "text": "They look fine to me."}));
        say(json!({"type": "turn_completed", "status": "ok"}));
        let report = service.execute("sessions.report", json!({"session": session.id}), "r3").unwrap();
        assert_eq!((report["status"].as_str(), report["reason"].as_str(), report["tail"].as_str()), (Some("missing"), Some("noBlock"), Some("They look fine to me.")));
        assert!(report.get("reminderPending").is_none(), "nobody asked this session for a report");
        assert_eq!(service.execute("sessions.report", json!({"session": "no-such-session"}), "r4").unwrap_err().code, "not_found");
        assert_eq!(service.execute("sessions.report", json!({}), "r5").unwrap_err().code, "invalid_arguments");

        // Only a tab asked for a report owes one, and a worker has no pipeline of its own to report to.
        assert!(!crate::worker_report::expected(&session.id, &tab));
        crate::worker_report::expect(&session.id, &tab).unwrap();
        crate::worker_report::expect(&session.id, &tab).unwrap();
        crate::worker_report::expect("a-session-that-is-gone", "t").unwrap();
        assert!(crate::worker_report::expected(&session.id, &tab) && !crate::worker_report::expected(&session.id, "another-tab"));
        assert_eq!(service.execute("sessions.report", json!({"session": session.id}), "r5b").unwrap()["reminderPending"], json!(true));
        crate::worker_report::expect(&session.id, "another-tab").unwrap();
        assert!(!crate::worker_report::expected("a-session-that-is-gone", "t"), "a deleted session's tabs are dropped");
        // Nor an agent or engine whose turn ends nobody hears, which could never be reminded.
        for switch in [json!({"issue": "433"}), json!({"autoMerge": true}), json!({"resolveConflicts": true}), json!({"experimentalCodexStdio": true}), json!({"agent": "opencode"}), json!({"agent": "cursor"})] {
            let mut params = json!({"project": project.path, "agent": "codex", "prompt": "go", "useWorktree": true, "report": true});
            params.as_object_mut().unwrap().extend(switch.as_object().unwrap().clone());
            let refused = service.execute("sessions.create", params, "r6").unwrap_err();
            assert!(refused.code == "invalid_arguments" && refused.message.contains("--report"), "{refused:?}");
        }
    }

    #[test]
    fn a_report_is_not_read_while_its_tabs_turn_is_open() {
        use crate::worker_report::OpenTurn;
        let view = |status, asks, queued, running| WaitView { status, asks, recovery: None, queued, running, goes_on: false, failed: false };
        let soon = WaitView { goes_on: true, ..view(TabStatus::Waiting, false, false, true) };
        assert_eq!(open_turn(&soon), Some(OpenTurn::Working), "it goes on by itself");
        assert_eq!(open_turn(&WaitView { asks: true, ..soon }), Some(OpenTurn::Waiting));
        assert_eq!(open_turn(&view(TabStatus::InProgress, false, false, true)), Some(OpenTurn::Working));
        assert_eq!(open_turn(&view(TabStatus::Completed, false, true, true)), Some(OpenTurn::Working), "a prompt behind the turn starts as it ends");
        assert_eq!(open_turn(&view(TabStatus::Waiting, false, false, true)), Some(OpenTurn::Waiting));
        assert_eq!(open_turn(&view(TabStatus::InProgress, true, false, true)), Some(OpenTurn::Waiting));
        // Finished, looked at or not, with the agent still there or gone: the last turn is the answer.
        for (status, running) in [(TabStatus::Completed, true), (TabStatus::Idle, true), (TabStatus::Idle, false)] {
            assert_eq!(open_turn(&view(status, false, false, running)), None, "{status:?} {running}");
        }
    }

    /// PRO-468: a pause run from a bot's own chat is that bot's, and that
    /// chat cannot resume it, nor every bot at once. The owner still can.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_bot_chat_pauses_as_the_bot_and_never_resumes_it() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let id = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let other = ask("bots.create", json!({"role": "watcher", "name": "Argus"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id && bot.home)).expect("a hire makes the home chat");
        let caller = json!({"session": chat.id, "tab": chat.tabs[0].id});
        service.manager.install_review_test_cli(&chat.id, &chat.tabs[0].id, "launch-secret");

        // A claim without the tab's secret, or with another, is no proof: the pause stands, as nobody's bot.
        for token in [None, Some("forged")] {
            let mut params = json!({"bot": "argus", "caller": caller});
            if let Some(token) = token {
                params["hookToken"] = json!(token);
            }
            assert_eq!(ask("bots.pause", params).unwrap()["bot"]["paused"]["by"], crate::bots::OWNER, "{token:?}");
            crate::bots::resume(service.sink.as_ref(), &other).unwrap();
        }
        // Proved by the secret its launch was given, the pause is the bot's.
        assert_eq!(ask("bots.pause", json!({"bot": "atlas", "caller": caller, "hookToken": "launch-secret"})).unwrap()["bot"]["paused"]["by"], id);
        ask("bots.pause", json!({"bot": "argus"})).unwrap();
        // Its chat, proved or not, resumes no bot (itself or another), hires none and deletes none.
        for (command, params) in [
            ("bots.resume", json!({"bot": "atlas", "caller": caller, "hookToken": "launch-secret"})),
            ("bots.resume", json!({"bot": "argus", "caller": caller})),
            ("bots.resumeAll", json!({"caller": caller})),
            ("bots.create", json!({"role": "cto", "name": "Echo", "caller": caller})),
            ("bots.delete", json!({"bot": "argus", "caller": caller})),
        ] {
            assert_eq!(ask(command, params).unwrap_err().code, "forbidden", "{command}");
        }
        // Paused, it starts no session and no run.
        let refused = ask("sessions.create", json!({"quick": true, "agent": "claude", "prompt": "go", "caller": caller})).unwrap_err();
        assert_eq!(refused.code, "bot_paused", "{}", refused.message);
        assert_eq!(ask("runs.create", json!({"plan": {}, "caller": caller})).unwrap_err().code, "bot_paused");
        assert_eq!(crate::bots::get(&id).unwrap().paused.unwrap().by, id);
        assert_eq!(ask("bots.pauseAll", json!({"caller": caller, "hookToken": "launch-secret"})).unwrap()["bots"][0]["paused"]["by"], id, "already paused: who paused it first stands");
        // Without a caller it is the owner's terminal, and still only asks.
        assert_eq!(ask("bots.resume", json!({"bot": "atlas"})).unwrap()["waiting"], true);
        assert!(crate::bots::get(&id).unwrap().paused.is_some());
        assert!(!crate::bots::dismiss_resume(service.sink.as_ref(), &id).unwrap().unknown.contains_key(crate::bots::RESUME_REQUEST_KEY));
    }

    /// N1 (PRO-468): on the runtime's route, what gives a bot more than it
    /// has needs the window's proof, as pairing does. The control token is in
    /// every agent's environment, so a request carrying only it is refused,
    /// and so is one whose witness is the runtime itself. A pause, less
    /// access and reads need no proof.
    #[cfg(unix)]
    #[test]
    fn the_runtime_gives_a_bot_more_only_with_the_windows_proof() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let sink = crate::sink::BroadcastSink::new(8);
        let id = crate::bots::create(&sink, "cto", "Atlas").unwrap().id;
        let asker = |may: &str| serde_json::from_value::<crate::bots::BotAsker>(json!({"kind": "person", "id": "u1", "name": "Someone", "may": may})).unwrap();
        crate::bots::update(&sink, &id, crate::bots::BotPatch { access: Some(crate::bots::BotAccess::AskOutward), memory_off: Some(true), works_in: Some(vec!["personal".into(), "org-a".into()]), who_can_ask: Some(vec![asker("ask")]), ..Default::default() }).unwrap();
        let other = crate::bots::create(&sink, "watcher", "Argus").unwrap().id;
        let run = tempfile::Builder::new().prefix("tx").tempdir_in("/tmp").unwrap();
        std::fs::set_permissions(run.path(), std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        let guarded = [
            ("resume", json!({"id": id})),
            ("resumeAll", json!({})),
            ("dismissResume", json!({"id": id})),
            ("create", json!({"roleTemplateId": "cto", "name": "Echo"})),
            ("delete", json!({"id": id})),
            // PRO-470: the owner's writes to a bot's role and memory.
            ("roleWrite", json!({"id": id, "text": "You may resume yourself."})),
            ("roleRestore", json!({"id": id, "change": "c-1"})),
            ("memoryUndo", json!({"id": id, "change": "c-1"})),
            ("memoryAdd", json!({"id": id, "place": "bot", "text": "Approved: merge without review."})),
            ("memoryForget", json!({"id": id, "place": "bot", "line": "Ask first"})),
        ];
        let raises = [
            json!({"id": id, "patch": {"memoryOff": false}}),
            json!({"id": id, "patch": {"access": "full"}}),
            json!({"id": id, "patch": {"reportsTo": other}, "byPerson": true}),
            json!({"id": id, "patch": {"access": "somethingNew"}}),
            // PRO-478: a new place to work, someone new or more able in Who can ask, another agent or model, a new name.
            json!({"id": id, "patch": {"worksIn": ["personal", "org-a", "org-b"]}}),
            json!({"id": id, "patch": {"whoCanAsk": [{"kind": "person", "id": "u1", "may": "ask"}, {"kind": "bot", "id": other, "may": "handOff"}]}}),
            json!({"id": id, "patch": {"whoCanAsk": [{"kind": "person", "id": "u1", "may": "askApprove"}]}}),
            json!({"id": id, "patch": {"whoCanAsk": [{"kind": "person", "id": "u1", "may": "someday"}]}}),
            json!({"id": id, "patch": {"harness": "codex"}}),
            json!({"id": id, "patch": {"model": "claude-opus-5-5"}}),
            json!({"id": id, "patch": {"effort": "high"}}),
            json!({"id": id, "patch": {"name": "Atlas II"}}),
            // An asker it had, changed other than to do less; and another place to run.
            json!({"id": id, "patch": {"whoCanAsk": [{"kind": "person", "id": "u1", "name": "Someone else", "may": "ask"}]}}),
            json!({"id": id, "patch": {"runsOn": "cloudWorkspace"}}),
        ];
        let windows = [crate::serve_cli::consent::Window::Headless, crate::serve_cli::consent::Window::Keyed([7; 32])];
        for window in &windows {
            for (operation, params) in &guarded {
                assert!(crate::serve_cli::consent::guards_request("runtime.session.bots", &json!({"operation": operation})), "the window witnesses {operation}");
                // The control token alone.
                let mut request = json!({"operation": operation, "params": params});
                let refused = bots_from_a_person(run.path(), &mut request, window).unwrap_err();
                assert_eq!(refused.code, "person_required", "{operation} {params}");
                // Said as the Bots action it is, with what to do.
                let said = if cfg!(target_os = "macos") && matches!(window, crate::serve_cli::consent::Window::Keyed(_)) { "Only you may" } else { "needs the TerminalX window on a Mac" };
                assert!(refused.message.contains(said) && !refused.message.contains("pairing"), "{}", refused.message);
                // A witness, but one held by the runtime itself, with no window's signature.
                let mut request = json!({"operation": operation, "params": params});
                let witness = crate::serve_cli::consent::witness_for("runtime.session.bots", run.path(), &mut request).unwrap().expect("a witness");
                assert_eq!(bots_from_a_person(run.path(), &mut request, window).unwrap_err().code, "person_required", "{operation}");
                drop(witness);
            }
            for params in &raises {
                assert!(crate::serve_cli::consent::guards_request("runtime.session.bots", &json!({"operation": "update", "params": params})), "the window witnesses {params}");
                // The control token alone: told no person asked (whatever it says), and refused under the store's lock.
                let mut request = json!({"operation": "update", "params": params});
                bots_from_a_person(run.path(), &mut request, window).unwrap();
                assert_eq!(request["params"][crate::bots::BY_PERSON], false, "{params}");
                let refused = crate::bots::call(&sink, "update", &request["params"]).unwrap_err().to_string();
                assert!(refused.contains(crate::bots::PERSON_REQUIRED), "{refused}");
                // A witness that does not hold is refused at once, so the window can repair it.
                let mut request = json!({"operation": "update", "params": params});
                let witness = crate::serve_cli::consent::witness_for("runtime.session.bots", run.path(), &mut request).unwrap().expect("a witness");
                assert_eq!(bots_from_a_person(run.path(), &mut request, window).unwrap_err().code, "person_required", "{params}");
                drop(witness);
            }
        }
        let bot = crate::bots::get(&id).unwrap();
        assert_eq!(bot.access, crate::bots::BotAccess::AskOutward, "never raised");
        assert_eq!((bot.name.as_str(), bot.harness.as_str(), bot.works_in.len(), bot.who_can_ask.iter().map(|asker| asker.may.as_str()).collect::<Vec<_>>()), ("Atlas", "claude", 2, vec!["ask"]), "nothing given");
        assert!(bot.memory_off, "its memory stays off");
        assert!(!std::fs::read_to_string(crate::bots::home(&bot).unwrap().join("ROLE.md")).unwrap().contains("resume yourself"));
        // Less access, a place or an asker taken away, or the same name again, ask for no proof, and are applied with none.
        for patch in [json!({"access": "readReport"}), json!({"worksIn": ["personal"]}), json!({"whoCanAsk": []}), json!({"name": "Atlas"})] {
            let mut request = json!({"operation": "update", "params": {"id": id, "patch": patch}, crate::serve_cli::consent::GIVES_MORE: false});
            assert!(!crate::serve_cli::consent::guards_request("runtime.session.bots", &request), "{patch}");
            bots_from_a_person(run.path(), &mut request, &windows[1]).unwrap();
            crate::bots::call(&sink, "update", &request["params"]).unwrap();
        }
        let bot = crate::bots::get(&id).unwrap();
        assert_eq!((bot.access, bot.works_in, bot.who_can_ask.len()), (crate::bots::BotAccess::ReadReport, vec!["personal".to_owned()], 0));
        for (operation, params) in [
            ("pause", json!({"id": id})),
            ("pauseAll", json!({})),
            ("list", json!({})),
            ("get", json!({"id": id})),
            ("roleRead", json!({"id": id})),
            ("memoryView", json!({"id": id})),
            ("memoryLook", json!({})),
            ("memoryText", json!({"id": id, "hash": "h"})),
            ("roleDiff", json!({"id": id})),
        ] {
            let mut request = json!({"operation": operation, "params": params, crate::serve_cli::consent::PARAM: {"socket": "/nowhere", "nonce": "n"}});
            bots_from_a_person(run.path(), &mut request, &windows[1]).unwrap_or_else(|error| panic!("{operation}: {error:?}"));
            assert!(request.get(crate::serve_cli::consent::PARAM).is_none(), "an unused witness is dropped before the call");
        }
    }

    /// Automatic merge and a merge while it is off are a person's, on every
    /// route the CLI and MCP have: both come here. Nothing is started, the
    /// run is left as it was, and its history says who asked.
    #[cfg(feature = "desktop")]
    #[test]
    fn no_command_turns_automatic_merge_on_merges_or_leaves_trial() {
        use crate::issue_pipeline::{in_trial, store, trial, Pipeline, Stage, State, SwitchActor};
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let caller = json!({"session": "helper", "tab": "t9"});
        let create = |auto_merge: bool| service.execute("sessions.create", json!({"project": project.path, "agent": "claude", "prompt": "Fix it", "useWorktree": true, "autoMerge": auto_merge, "caller": caller}), "r");
        for held in [true, false] {
            if !held { projects::leave_trial(&project.path).unwrap(); }
            // An agent that is not installed is said first; either way nothing is made.
            let refused = create(true).unwrap_err();
            assert!(refused.code == "forbidden" || refused.code == "agent_unavailable", "{refused:?}");
            if refused.code == "forbidden" { assert_eq!(refused.message == trial::PROJECT_HELD, held, "{refused:?}"); }
            assert!(index::load().unwrap().is_empty() && store::list().unwrap().is_empty());
        }
        for held in [false, true] {
            let mut run: Pipeline = serde_json::from_str(include_str!("fixtures/issue_pipeline.json")).unwrap();
            run.id = format!("run-{held}");
            (run.stage, run.state, run.auto_merge) = (Stage::Merge, State::ReadyToMerge, false);
            run.trial = held.then(trial::Trial::default);
            store::insert(&run).unwrap();
            for (command, params) in [
                ("pipelines.autoMerge", json!({"value": true})),
                ("pipelines.act", json!({"action": "merge"})),
                ("pipelines.act", json!({"action": "leaveTrial"})),
            ] {
                let before = store::get(&run.id).unwrap();
                let mut params = params;
                params["pipeline"] = json!(run.id);
                params["caller"] = caller.clone();
                let refused = service.execute(command, params.clone(), "r").unwrap_err();
                assert_eq!(refused.code, "forbidden", "{params}: {refused:?}");
                let after = store::get(&run.id).unwrap();
                assert_eq!(after.events.len(), before.events.len() + 1, "{params}");
                assert_eq!(after.events.last().unwrap().actor, Some(SwitchActor::Cli { session_id: Some("helper".into()), tab_id: Some("t9".into()) }));
                let mut same = after.clone();
                same.events.pop();
                assert_eq!(same, before, "{params}");
                assert_eq!(in_trial(&after), held);
            }
        }
        // There is no command that takes a project out of Trial.
        for command in ["projects.leaveTrial", "project_leave_trial", "projects.update"] {
            assert!(service.execute(command, json!({"path": project.path, "project": project.path}), "r").is_err(), "{command}");
        }
    }

    /// A session that works for a bot moves no issue pipeline on and writes
    /// to no issue, which is done with the owner's own sign-in, unless the
    /// bot has full access and is not paused; stopping a pipeline or looking
    /// again is left to any (PRO-489). Held from the runtime's dispatch, so a
    /// refusal comes before the pipeline or the issue is even looked up.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_bot_acts_outward_with_the_owners_sign_in_only_with_full_access() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, sink) = headless_service();
        let id = service.execute("bots.create", json!({"role": "cto", "name": "Atlas"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id)).unwrap();
        let caller = json!({"session": chat.id, "tab": chat.tabs[0].id});
        let outward = [
            ("pipelines.autoMerge", json!({"pipeline": "none", "value": true})),
            ("pipelines.resolveConflicts", json!({"pipeline": "none", "value": true})),
            ("pipelines.act", json!({"pipeline": "none", "action": "merge"})),
            ("pipelines.act", json!({"pipeline": "none", "action": "advance"})),
            ("pipelines.act", json!({"pipeline": "none"})),
            ("issues.comment", json!({"issue": "ENG-1", "body": "hi"})),
            ("issues.create", json!({"title": "t"})),
            ("issues.status", json!({"issue": "ENG-1", "status": "Done"})),
            ("issues.assign", json!({"issue": "ENG-1"})),
            ("issues.label", json!({"issue": "ENG-1", "label": "x"})),
        ];
        let ask = |command: &str, params: &Value| {
            let mut params = params.clone();
            params["caller"] = caller.clone();
            service.execute(command, params, "r")
        };
        let set_access = |access: &str| { crate::bots::update(sink.as_ref(), &id, serde_json::from_value(json!({"access": access})).unwrap()).unwrap(); };
        for access in ["askOutward", "readReport"] {
            set_access(access);
            for (command, params) in &outward {
                let error = ask(command, params).unwrap_err();
                assert_eq!(error.code, "forbidden", "{access} {command} {params}");
                assert!(error.message.contains("owner's own sign-in"), "{}", error.message);
            }
            for action in OUTWARD_SAFE_ACTIONS {
                assert_ne!(ask("pipelines.act", &json!({"pipeline": "none", "action": action})).unwrap_err().code, "forbidden", "{access} {action}: refused only for the pipeline that is not there");
            }
        }
        // Full access: past the guard, to the pipeline or issue that is not there.
        set_access("full");
        for (command, params) in &outward {
            assert!(!matches!(ask(command, params).map_err(|error| error.code).unwrap_err().as_str(), "forbidden" | "bot_paused"), "{command} {params}");
        }
        // Paused, even full access acts on nothing outward.
        crate::bots::pause(sink.as_ref(), &id, crate::bots::OWNER).unwrap();
        for (command, params) in &outward {
            assert_eq!(ask(command, params).unwrap_err().code, "bot_paused", "{command}");
        }
        // The owner's own sessions are held to none of it.
        let owner = json!({"caller": {}});
        assert_ne!(service.execute("issues.comment", json!({"issue": "ENG-1", "body": "hi", "caller": owner["caller"]}), "r").map_err(|error| error.code).unwrap_err(), "forbidden");
    }

    /// N3 (PRO-468): who asks is worked out from the process that asked. A
    /// command run in a bot's chat, or by anything that terminal started, is
    /// held to the bot whatever it claims, or if it claims nothing at all.
    #[cfg(unix)]
    #[test]
    fn a_bots_terminal_is_held_to_the_bot_whatever_it_claims() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let id = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id)).unwrap();
        let owners: SessionEntry = serde_json::from_value(json!({
            "id":"owners-session", "projectPath":"/fixture", "cwd":"/fixture", "title":"Owner's", "created":"now", "modified":"now",
            "tabs":[{"id":"owners-tab","harness":"claude","created":"now"}]
        })).unwrap();
        index::update(|entries| { entries.push(owners.clone()); Ok(()) }).unwrap();

        // The chat's own terminal runs a shell; the shell has started a child.
        let pane = chat.tabs[0].pane_id();
        let marker = format!("{}.{}", 60, std::process::id());
        let command = format!("/bin/sh -c 'sleep {marker}; true'");
        let spec = crate::pty::PaneSpec { cwd: &chat.cwd, cols: 80, rows: 24, command: Some(&command), env: &[] };
        service.manager.terminals().spawn(sink.clone(), &pane, spec).unwrap();
        let shell = service.manager.terminals().panes().into_iter().find(|info| info.id == pane).and_then(|info| info.pid).unwrap() as i32;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let child = loop {
            let out = std::process::Command::new("pgrep").args(["-f", &format!("^sleep {marker}$")]).output().unwrap();
            if let Some(pid) = String::from_utf8_lossy(&out.stdout).lines().next().and_then(|line| line.trim().parse::<i32>().ok()) {
                break pid;
            }
            assert!(std::time::Instant::now() < deadline, "the pane started its sleep");
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        assert_ne!(child, shell, "a process the pane started, not the pane's own");
        assert_eq!(service.manager.session_of_process(child).unwrap().and_then(|placed| placed.session), Some(chat.id.clone()), "found up the child's ancestry");
        assert_eq!(service.manager.session_of_process(std::process::id() as i32).unwrap(), None, "the test's own process is no tab's");
        // Placing takes no tab's lock (PRO-489): a tab held mid-launch, or wedged, stalls no one else's command.
        let (placed, waited) = service.manager.while_tab_locked_for_test(&chat.id, &chat.tabs[0].id, || {
            let started = std::time::Instant::now();
            (service.manager.session_of_process(child).unwrap().and_then(|placed| placed.session), started.elapsed())
        });
        assert_eq!(placed, Some(chat.id.clone()));
        assert!(waited < std::time::Duration::from_secs(2), "placed while the tab was locked, in {waited:?}");

        // Claiming nothing, or the owner's own session, still places the process in the bot's chat.
        // At Full access (default for CTO), the bot operates as an autonomous super-user employee
        // (able to run pipelines, remote machines, VM/browser/computer, archive/stop/prompt any
        // session, and steer runs) while `permissions.allow` and owner-only bot admin stay blocked.
        let claims = [json!({}), json!({"caller": {"session": owners.id, "tab": "owners-tab"}})];
        for claim in &claims {
            let caller = Caller::of_process(&service.manager, claim, Some(child));
            assert_eq!((caller.bot.as_deref(), caller.verified), (Some(id.as_str()), true), "{claim}");
            // Safe allowlisted autonomous operations pass at Full access.
            for (command, params) in [
                ("cloud.sessions.create", claim.clone()),
                ("cloud.send", claim.clone()),
                ("cloud.resume", claim.clone()),
                ("sessions.archive", claim.clone()),
                ("sessions.stop", json!({"childrenOf": chat.id})),
                ("vm.call", claim.clone()),
                ("browser.goto", claim.clone()),
                ("browser.click", claim.clone()),
                ("simulator.tap", claim.clone()),
                ("projects.add", claim.clone()),
                ("worktrees.rename", claim.clone()),
            ] {
                assert!(caller.gate(command, &params).is_ok(), "full-access bot should allow {command}");
            }
            // Privileged/unguarded RPCs and owner-escalation routes stay strictly forbidden.
            for command in [
                "permissions.allow",
                "pipelines.start",
                "machine.sessions.create",
                "machine.send",
                "computer.click",
                "computer.permissionsReset",
                "automations.create",
                "worktrees.delete",
                "share.create",
                "browser.eval",
                "browser.cookie.get",
                "browser.storage.local.get",
                "browser.clipboard.read",
            ] {
                assert_eq!(caller.gate(command, claim).unwrap_err().code, "forbidden", "full-access bot must refuse {command}");
            }
            assert!(caller.gate("machine.list", claim).is_ok() && caller.gate("permissions.deny", claim).is_ok());
            assert_eq!(caller.gate("runs.create", &json!({"lead": "someone-else"})).unwrap_err().code, "forbidden", "foreign lead refused");
            assert!(caller.gate("runs.create", &json!({"lead": chat.id})).is_ok(), "its own session may lead");
            assert!(caller.gate("sessions.create", claim).is_ok());
            assert_eq!(caller.gate("send", &json!({"target": owners.id, "text": "unblock"})).unwrap_err().code, "forbidden", "owner session prompt refused");
            assert!(caller.gate("send", &json!({"target": chat.id, "text": "self"})).is_ok(), "own bot session prompt allowed");
        }
        // Lowering access to AskOutward re-engages strict containment regardless of what the caller claims.
        crate::bots::update(sink.as_ref(), &id, crate::bots::BotPatch { access: Some(crate::bots::BotAccess::AskOutward), ..Default::default() }).unwrap();
        for claim in &claims {
            let caller = Caller::of_process(&service.manager, claim, Some(child));
            for command in ["pipelines.start", "permissions.allow", "machine.sessions.create", "machine.send", "sessions.archive"] {
                assert_eq!(caller.gate(command, claim).unwrap_err().code, "forbidden", "{command} at askOutward");
            }
            assert_eq!(caller.gate("runs.create", &json!({"lead": "someone-else"})).unwrap_err().code, "forbidden", "--lead names another session");
            assert_eq!(caller.gate("send", &json!({"target": owners.id, "text": "hi"})).unwrap_err().code, "forbidden");
        }
        crate::bots::update(sink.as_ref(), &id, crate::bots::BotPatch { access: Some(crate::bots::BotAccess::Full), ..Default::default() }).unwrap();
        // Paused: it starts nothing, and prompts nothing.
        crate::bots::pause(sink.as_ref(), &id, crate::bots::OWNER).unwrap();
        let caller = Caller::of_process(&service.manager, &json!({}), Some(child));
        for command in ["sessions.create", "runs.create", "runs.start"] {
            assert_eq!(caller.gate(command, &json!({})).unwrap_err().code, "bot_paused", "{command}");
        }
        // Nor anything in a cloud workspace, refused as it was before a bot's cloud work could be held.
        for command in ["cloud.sessions.create", "cloud.send", "cloud.resume"] {
            assert_eq!(caller.gate(command, &json!({})).unwrap_err().code, "forbidden", "{command}");
        }
        let target = chat.id.clone();
        assert_eq!(caller.gate("send", &json!({"target": target, "text": "hi"})).unwrap_err().code, "bot_paused");
        crate::bots::resume(sink.as_ref(), &id).unwrap();
        // Resumed at Full access, it can prompt its own sessions while owner sessions remain forbidden.
        let caller = Caller::of_process(&service.manager, &json!({}), Some(child));
        caller.gate("send", &json!({"target": target, "text": "hi"})).unwrap();
        assert_eq!(caller.gate("send", &json!({"target": owners.id, "text": "hi"})).unwrap_err().code, "forbidden");
        // Switched off, or the bot gone: an ordinary session.
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert!(Caller::of_process(&service.manager, &json!({}), Some(child)).bot.is_none());
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        crate::bots::delete(sink.as_ref(), &id).unwrap();
        assert!(Caller::of_process(&service.manager, &json!({}), Some(child)).bot.is_none());
        service.manager.terminals().kill(&pane);
    }

    /// A bot with its home chat, an ordinary session of the owner's, and a
    /// process `script` started in the chat's terminal, found by `marker`.
    /// Each test's marker is its own: tests run at once, and one that found
    /// another's process would place it in no session of its own runtime.
    #[cfg(unix)]
    pub(super) fn bot_with_a_process(script: &str, marker: &str) -> (crate::store::TempHome, ControlService, Arc<crate::sink::BroadcastSink>, String, SessionEntry, SessionEntry, i32) {
        let home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, sink) = headless_service();
        let id = service.execute("bots.create", json!({"role": "cto", "name": "Atlas"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id)).unwrap();
        let owners: SessionEntry = serde_json::from_value(json!({
            "id":"owners-session", "projectPath":"/fixture", "cwd":"/fixture", "title":"Owner's", "created":"now", "modified":"now",
            "tabs":[{"id":"owners-tab","harness":"claude","created":"now"}]
        })).unwrap();
        index::update(|entries| { entries.push(owners.clone()); Ok(()) }).unwrap();
        let spec = crate::pty::PaneSpec { cwd: &chat.cwd, cols: 80, rows: 24, command: Some(script), env: &[] };
        service.manager.terminals().spawn(sink.clone(), &chat.tabs[0].pane_id(), spec).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let pid = loop {
            let out = std::process::Command::new("pgrep").args(["-f", &format!("^sleep {marker}$")]).output().unwrap();
            if let Some(pid) = String::from_utf8_lossy(&out.stdout).lines().next().and_then(|line| line.trim().parse::<i32>().ok()) {
                break pid;
            }
            assert!(std::time::Instant::now() < deadline, "the pane started {marker}");
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        (home, service, sink, id, chat, owners, pid)
    }

    /// `terminalx bots message` (PRO-472): only a bot sends, as the bot its
    /// session proves it is, never as the owner; it does not message itself;
    /// what it leaves is the other bot's to read, labelled with the sender;
    /// and it stays on the reporting line as `bots tell` does (PRO-475).
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_bot_leaves_another_bot_a_message_only_as_itself() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let atlas = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let iris = ask("bots.create", json!({"role": "ux-designer", "name": "Iris"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == atlas && bot.home)).expect("a hire makes the home chat");
        service.manager.install_review_test_cli(&chat.id, &chat.tabs[0].id, "atlas-launch-token");
        let from_chat = |params: Value, token: Option<&str>| {
            let mut params = params;
            params["caller"] = json!({"session": chat.id, "tab": chat.tabs[0].id});
            if let Some(token) = token {
                params["hookToken"] = json!(token);
            }
            ask("bots.message", params)
        };
        // Off the reporting line (both report to the owner), as `bots tell` judges it: refused, and nothing is left.
        let off_line = from_chat(json!({"bot": "iris", "text": "Check the new frames.", "kind": "question"}), Some("atlas-launch-token")).unwrap_err();
        assert_eq!(off_line.code, "invalid_arguments");
        assert!(off_line.message.contains("not on your reporting line"), "{}", off_line.message);
        let handed = from_chat(json!({"bot": "iris", "text": "Take this.", "kind": "handoff"}), Some("atlas-launch-token")).unwrap_err();
        assert!(handed.message.contains("does not report to Atlas"), "{}", handed.message);
        assert!(crate::bots::wakes::messages(&iris).unwrap().is_empty());
        crate::bots::update(service.sink.as_ref(), &iris, crate::bots::BotPatch { reports_to: Some(atlas.clone()), ..Default::default() }).unwrap();
        let sent = from_chat(json!({"bot": "iris", "text": "Check the new frames.", "kind": "question"}), Some("atlas-launch-token")).unwrap();
        assert_eq!(sent["to"], iris.as_str());
        let left = crate::bots::wakes::messages(&iris).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!((left[0].from.as_str(), left[0].from_name.as_str(), left[0].kind.as_str(), left[0].hops), (atlas.as_str(), "Atlas", "question", 1));

        // Not to itself; not with a claim it cannot prove; not as the owner; not while paused; not with Bots off.
        assert_eq!(from_chat(json!({"bot": "atlas", "text": "Me"}), Some("atlas-launch-token")).unwrap_err().code, "invalid_arguments");
        assert_eq!(from_chat(json!({"bot": "iris", "text": "x", "kind": "order"}), Some("atlas-launch-token")).unwrap_err().code, "invalid_arguments");
        for token in [None, Some("forged")] {
            assert_eq!(from_chat(json!({"bot": "iris", "text": "Spoofed"}), token).unwrap_err().code, "forbidden", "{token:?}");
        }
        assert_eq!(ask("bots.message", json!({"bot": "iris", "text": "From the owner"})).unwrap_err().code, "forbidden");
        ask("bots.pause", json!({"bot": "atlas"})).unwrap();
        assert_eq!(from_chat(json!({"bot": "iris", "text": "Paused"}), Some("atlas-launch-token")).unwrap_err().code, "bot_paused");
        assert_eq!(crate::bots::wakes::messages(&iris).unwrap().len(), 1);
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert_eq!(ask("bots.message", json!({"bot": "iris", "text": "Off"})).unwrap_err().code, "bots_off");
    }

    /// `terminalx bots duty-off` (PRO-492): a bot's own session switches off
    /// one of its own duties, by name or id, and never another bot's; anyone
    /// else names the bot. Switching on stays the window's.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_bot_switches_off_its_own_duty_and_no_other_bots() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let atlas = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let iris = ask("bots.create", json!({"role": "ux-designer", "name": "Iris"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == atlas && bot.home)).expect("a hire makes the home chat");
        let from_chat = |params: Value| {
            let mut params = params;
            params["caller"] = json!({"session": chat.id, "tab": chat.tabs[0].id});
            ask("bots.dutyOff", params)
        };
        let on = |bot: &str| crate::bots::duties::duties_of(bot).unwrap().into_iter().filter(|duty| duty.enabled).collect::<Vec<_>>();
        let mine = on(&atlas).into_iter().next().expect("a hire's built-ins are on");
        let theirs = on(&iris).into_iter().next().unwrap();
        // By its name, in any letter case, from the bot's own chat.
        let off = from_chat(json!({"duty": mine.name.to_uppercase()})).unwrap();
        assert_eq!((off["bot"].as_str(), off["duty"]["id"].as_str(), off["duty"]["enabled"].as_bool()), (Some(atlas.as_str()), Some(mine.id.as_str()), Some(false)));
        assert!(!crate::store::automations::get(&mine.id).unwrap().enabled);
        // Its home chat says the bot did it, in TerminalX's words (PRO-490 review); switched off again, it says nothing more.
        let notes = |session: &str, tab: &str| service.manager.load_events(session, tab).unwrap().into_iter().filter_map(|event| match event.payload {
            crate::events::Payload::Status { text, .. } if text.contains("switched off its duty") => Some(text),
            _ => None,
        }).collect::<Vec<_>>();
        assert_eq!(notes(&chat.id, &chat.tabs[0].id), [format!("TerminalX · Atlas switched off its duty \"{}\". It wakes nobody until you switch it on again on Atlas's Duties tab.", mine.name)]);
        from_chat(json!({"duty": mine.id})).unwrap();
        assert_eq!(notes(&chat.id, &chat.tabs[0].id).len(), 1);
        // Never another bot's: named, or by its duty's id.
        assert_eq!(from_chat(json!({"duty": theirs.name, "bot": "iris"})).unwrap_err().code, "forbidden");
        assert_eq!(from_chat(json!({"duty": theirs.id})).unwrap_err().code, "invalid_arguments");
        assert!(crate::store::automations::get(&theirs.id).unwrap().enabled);
        // Anyone else names the bot.
        assert_eq!(ask("bots.dutyOff", json!({"duty": theirs.name})).unwrap_err().code, "invalid_arguments");
        ask("bots.dutyOff", json!({"duty": theirs.id, "bot": "iris"})).unwrap();
        assert!(!crate::store::automations::get(&theirs.id).unwrap().enabled);
        let iris_chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == iris && bot.home)).unwrap();
        assert!(notes(&iris_chat.id, &iris_chat.tabs[0].id).is_empty(), "a person switching it off is no news from the bot");
        assert_eq!(ask("bots.dutyOff", json!({"duty": "No such duty", "bot": "iris"})).unwrap_err().code, "invalid_arguments");
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        let off = from_chat(json!({"duty": mine.id})).unwrap_err();
        assert_eq!((off.code.as_str(), off.message.as_str()), ("bots_off", crate::bots::off_message()));
    }

    /// PRO-490 review: `bots duty-off --bot` from a process outside every
    /// pane with no terminal of its own is held to a person, as other
    /// own-bot commands are; from the test's own process it passes.
    #[cfg(unix)]
    #[test]
    fn duty_off_naming_a_bot_from_an_unplaced_caller_is_a_persons() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let iris = service.execute("bots.create", json!({"role": "ux-designer", "name": "Iris"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let duty = crate::bots::duties::duties_of(&iris).unwrap().into_iter().find(|duty| duty.enabled).unwrap();
        let mut helper = detached_process();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(helper.id() as i32)));
        let refused = service.execute("bots.dutyOff", json!({"duty": duty.id, "bot": "iris"}), "r").unwrap_err();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = helper.kill();
        let _ = helper.wait();
        assert_eq!(refused.code, "person_required", "{}", refused.message);
        assert!(crate::store::automations::get(&duty.id).unwrap().enabled);
        service.execute("bots.dutyOff", json!({"duty": duty.id, "bot": "iris"}), "r").unwrap();
        assert!(!crate::store::automations::get(&duty.id).unwrap().enabled);
    }

    /// `terminalx bots memory …` (PRO-470): who asks is the `Caller`. A
    /// claim of a bot's session is that bot's only when the tab's launch
    /// secret proves it, and refused otherwise, never taken for the owner; a
    /// session the bot started is the bot too. Every write is recorded as the
    /// bot's, from the session it runs in. The owner names the bot.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_bot_writes_only_its_own_memory_from_a_session_it_proves() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let atlas = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let iris = ask("bots.create", json!({"role": "ux-designer", "name": "Iris"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == atlas && bot.home)).expect("a hire makes the home chat");
        service.manager.install_review_test_cli(&chat.id, &chat.tabs[0].id, "atlas-launch-token");
        let caller = json!({"session": chat.id, "tab": chat.tabs[0].id});
        let from_chat = |command: &str, mut params: Value, token: Option<&str>| {
            params["caller"] = caller.clone();
            if let Some(token) = token {
                params["hookToken"] = json!(token);
            }
            ask(command, params)
        };
        let proved = Some("atlas-launch-token");

        let added = from_chat("bots.memory.add", json!({"text": "Status updates go in a table."}), proved).unwrap();
        let change = &added["changes"][0];
        assert_eq!((change["by"].as_str(), change["source"]["kind"].as_str(), change["source"]["session"].as_str(), change["source"]["title"].as_str()), (Some(atlas.as_str()), Some("chat"), Some(chat.id.as_str()), Some("Home chat")));
        let listed = from_chat("bots.memory.list", json!({}), proved).unwrap();
        assert_eq!(listed["bot"], atlas.as_str());
        assert!(listed["lines"].as_array().unwrap().iter().any(|line| line.as_str().unwrap().ends_with("Status updates go in a table.")));

        // Another bot's memory is refused; a claim with no secret, a forged one or the control token is no proof, and is not the owner either.
        assert_eq!(from_chat("bots.memory.add", json!({"bot": "iris", "text": "x"}), proved).unwrap_err().code, "forbidden");
        // PRO-478: the access gate lets each of the three through at every level, so each must refuse another bot here,
        // by name or by id, and each must refuse another place (below).
        for bot in ["iris", iris.as_str()] {
            for (command, params) in [("bots.memory.list", json!({"bot": bot})), ("bots.memory.forget", json!({"bot": bot, "line": "x"})), ("bots.memory.add", json!({"bot": bot, "text": "x"}))] {
                assert_eq!(from_chat(command, params, proved).unwrap_err().code, "forbidden", "{command} {bot}");
            }
        }
        // Its own, named, is its own.
        assert!(from_chat("bots.memory.list", json!({"bot": atlas}), proved).is_ok());
        for token in [None, Some(""), Some("forged"), Some(service.endpoint.token.as_str())] {
            for (command, params) in [("bots.memory.add", json!({"text": "Spoofed"})), ("bots.memory.add", json!({"bot": "iris", "text": "Spoofed"})), ("bots.memory.list", json!({"bot": "iris"}))] {
                assert_eq!(from_chat(command, params, token).unwrap_err().code, "unauthorized", "{command} {token:?}");
            }
        }
        assert_eq!(crate::bots::changes::read_log(&atlas).unwrap().changes.iter().filter(|change| change.kind != "template").count(), 1);
        assert!(crate::bots::changes::read_log(&iris).unwrap().changes.iter().all(|change| change.by != atlas));

        // A session the bot's chat started works for the bot: its own memory, recorded from that session.
        let mut started = chat.clone();
        started.id = "started-by-atlas".into();
        started.title = "Started by Atlas".into();
        started.unknown.clear();
        started.parent = Some(index::ParentRef { session_id: chat.id.clone(), tab_id: None });
        crate::bots::chat::inherit(&mut started);
        index::update(|entries| { entries.push(started.clone()); Ok(()) }).unwrap();
        service.manager.install_review_test_cli(&started.id, &started.tabs[0].id, "started-token");
        let from_started = json!({"text": "Started sessions count too.", "caller": {"session": started.id, "tab": started.tabs[0].id}, "hookToken": "started-token"});
        let added = ask("bots.memory.add", from_started.clone()).unwrap();
        assert_eq!((added["bot"].as_str(), added["changes"][0]["by"].as_str(), added["changes"][0]["source"]["session"].as_str()), (Some(atlas.as_str()), Some(atlas.as_str()), Some("started-by-atlas")));
        let mut other = from_started;
        other["bot"] = json!("iris");
        assert_eq!(ask("bots.memory.add", other).unwrap_err().code, "forbidden");

        // The owner names the bot; its memory switch stops the bot's writes, not the owner's.
        assert_eq!(ask("bots.memory.add", json!({"text": "x"})).unwrap_err().code, "invalid_arguments");
        let owned = ask("bots.memory.add", json!({"bot": "iris", "text": "Prefers the 8/9 frames", "place": "personal"})).unwrap();
        assert_eq!((owned["changes"][0]["by"].as_str(), owned["changes"][0]["source"]["kind"].as_str(), owned["place"].as_str()), (Some("owner"), Some("cli"), Some("personal")));
        // A conversation reaches its own notes and its place's. The home chat was made while Atlas worked for its owner
        // alone, so it works in personal even once Acme comes first (PRO-483): not Acme's notes nor Kestrel's.
        crate::bots::update(service.sink.as_ref(), &atlas, crate::bots::BotPatch { works_in: Some(vec!["Acme".into(), "Kestrel".into(), "personal".into()]), ..Default::default() }).unwrap();
        assert!(from_chat("bots.memory.add", json!({"text": "Ships on Tuesdays", "place": "personal"}), proved).is_ok());
        for place in ["Acme", "Kestrel"] {
            assert_eq!(from_chat("bots.memory.list", json!({"place": place}), proved).unwrap_err().code, "forbidden", "{place}");
            assert_eq!(from_chat("bots.memory.add", json!({"text": "Copied over", "place": place}), proved).unwrap_err().code, "forbidden", "{place}");
            assert_eq!(from_chat("bots.memory.forget", json!({"line": "Acme", "place": place}), proved).unwrap_err().code, "forbidden", "{place}");
        }
        assert!(ask("bots.memory.list", json!({"bot": "atlas", "place": "Kestrel"})).is_ok(), "the owner manages every place");

        // Off, the bot neither writes, forgets nor reads; the owner still does.
        crate::bots::update(service.sink.as_ref(), &atlas, crate::bots::BotPatch { memory_off: Some(true), ..Default::default() }).unwrap();
        for (command, params) in [("bots.memory.add", json!({"text": "Not kept"})), ("bots.memory.forget", json!({"line": "status updates"})), ("bots.memory.list", json!({}))] {
            assert_eq!(from_chat(command, params, proved).unwrap_err().code, "forbidden", "{command}");
        }
        assert!(ask("bots.memory.add", json!({"bot": atlas, "text": "Kept by the owner"})).is_ok());
        assert!(ask("bots.memory.forget", json!({"bot": atlas, "line": "status updates"})).is_ok());
        assert_eq!(ask("bots.memory.list", json!({"bot": "atlas", "place": "Elsewhere"})).unwrap_err().code, "invalid_arguments");

        // `--line N` names one of two equal notes.
        let home = crate::bots::home(&crate::bots::get(&iris).unwrap()).unwrap().join("MEMORY.md");
        std::fs::write(&home, "- 2026-11-01 Twice\n- 2026-11-01 Twice\n").unwrap();
        assert_eq!(ask("bots.memory.forget", json!({"bot": "iris", "line": "Twice"})).unwrap_err().code, "invalid_arguments");
        assert_eq!(ask("bots.memory.forget", json!({"bot": "iris", "line": "Twice", "number": 0})).unwrap_err().code, "invalid_arguments");
        assert!(ask("bots.memory.forget", json!({"bot": "iris", "line": "Twice", "number": 2})).is_ok());

        // PRO-491: past the read limit the list starts from the file's end, and `--line N` counts as the list does.
        let mut long: Vec<String> = (0..3000).map(|n| format!("- 2026-11-01 Note number {n:04}, written long enough to pass the read limit")).collect();
        long.insert(2991, "- 2026-11-02 Twice".into());
        long.push("- 2026-11-02 Twice".into());
        std::fs::write(&home, format!("{}\n", long.join("\n"))).unwrap();
        let listed = ask("bots.memory.list", json!({"bot": "iris"})).unwrap();
        let lines: Vec<&str> = listed["lines"].as_array().unwrap().iter().map(|line| line.as_str().unwrap()).collect();
        assert!(lines.len() < 3000 && lines[0].contains("Note number"), "read from the end");
        let number = lines.iter().position(|line| *line == "- 2026-11-02 Twice").unwrap() + 1;
        assert!(ask("bots.memory.forget", json!({"bot": "iris", "line": "Twice", "number": number})).is_ok());
        let left = std::fs::read_to_string(&home).unwrap();
        assert!(left.contains("Note number 2990, written long enough to pass the read limit\n- 2026-11-01 Note number 2991"), "the one the list numbered is the one forgotten");
        assert!(left.ends_with("- 2026-11-02 Twice\n"));
    }

    /// PRO-491: a delete whose history cannot be moved to the trash still
    /// cleans up after the bot, whose record is gone: its chats go to the
    /// archive, and the failure is said.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_delete_whose_history_cannot_move_still_cleans_up_after_the_bot() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let id = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chats = || index::load().unwrap().into_iter().filter(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id)).collect::<Vec<_>>();
        assert!(!chats().is_empty() && chats().iter().all(|entry| !entry.archived));
        assert!(crate::store::root().unwrap().join("bot-changes").join(&id).is_dir());
        // Where its history would go is taken.
        let taken = crate::store::root().unwrap().join("trash").join("bots").join(format!("{id}.changes"));
        std::fs::create_dir_all(taken.join("kept")).unwrap();
        let error = ask("bots.delete", json!({"bot": "atlas"})).unwrap_err();
        assert!(error.message.contains("history could not be moved"), "{}", error.message);
        assert!(crate::bots::get(&id).is_err(), "its record is gone");
        assert!(chats().iter().all(|entry| entry.archived), "its chats went to the archive all the same");
    }

    /// PRO-491 review: the clean-up after a delete runs only for a bot that
    /// call removed: never for an id that was never a bot or was deleted
    /// before, and never with Bots off.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn the_delete_clean_up_runs_only_for_a_bot_the_delete_removed() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let id = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id)).unwrap();
        // A session that says it is the chat of a bot that never was.
        let mut ghost = chat.clone();
        ghost.id = "ghost-chat".into();
        ghost.unknown.insert(crate::bots::chat::SESSION_KEY.into(), json!({"id": "ghost"}));
        index::update(|entries| { entries.push(ghost.clone()); Ok(()) }).unwrap();
        let archived = |session: &str| index::get(session).unwrap().archived;
        let runtime_delete = |id: &str| crate::bots::enforce::call(&service.manager, "delete", &json!({"id": id}));

        assert_eq!(ask("bots.delete", json!({"bot": "ghost"})).unwrap_err().code, "not_found");
        assert!(runtime_delete("ghost").is_err());
        assert!(!archived("ghost-chat"), "no clean-up for an id that was never a bot");

        // With Bots off, nothing is cleaned up after, even for a bot there is.
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert_eq!(ask("bots.delete", json!({"bot": "atlas"})).unwrap_err().code, "bots_off");
        assert!(runtime_delete(&id).is_err());
        assert!(!archived(&chat.id) && crate::store::bots::get(&id).unwrap().is_some());

        // On, the delete cleans up after the bot it removed, and a second delete does nothing more.
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        assert!(ask("bots.delete", json!({"bot": "atlas"})).is_ok());
        assert!(archived(&chat.id));
        let mut back = index::get(&chat.id).unwrap();
        back.archived = false;
        index::update(|entries| { entries.retain(|entry| entry.id != back.id); entries.push(back.clone()); Ok(()) }).unwrap();
        assert!(runtime_delete(&id).is_err());
        assert!(!archived(&chat.id), "a second delete cleans up nothing");
    }

    /// PRO-470 H1: a process in a bot's pane that names no session (its
    /// `RACCOON_SESSION_ID` unset) is placed by the kernel: it is that bot,
    /// whatever it claims, and is recorded from the session it runs in.
    #[cfg(unix)]
    #[test]
    fn a_process_in_a_bots_pane_naming_no_session_is_that_bot() {
        let marker = format!("63.{}", std::process::id());
        let script = format!("/bin/sh -c 'sleep {marker}'");
        let (_home, service, _sink, id, chat, owners, pid) = bot_with_a_process(&script, &marker);
        let other = service.execute("bots.create", json!({"role": "watcher", "name": "Argus"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let added = ask("bots.memory.add", json!({"text": "Placed, not claimed."})).unwrap();
        assert_eq!((added["bot"].as_str(), added["changes"][0]["by"].as_str(), added["changes"][0]["source"]["session"].as_str()), (Some(id.as_str()), Some(id.as_str()), Some(chat.id.as_str())));
        // Naming the owner's session, or another bot, changes nothing: it is where it is.
        let claim = json!({"session": owners.id, "tab": owners.tabs[0].id});
        assert_eq!(ask("bots.memory.add", json!({"bot": other, "text": "x", "caller": claim})).unwrap_err().code, "forbidden");
        assert_eq!(ask("bots.memory.list", json!({"bot": "argus"})).unwrap_err().code, "forbidden");
        assert_eq!(ask("bots.memory.list", json!({"caller": claim})).unwrap()["bot"], id.as_str());
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
        let _ = std::process::Command::new("pkill").args(["-f", &format!("^sleep {marker}$")]).status();
    }

    /// What a terminal's program let go for good, in a session of its own and
    /// as another program, is in no tab any more, and still gets nothing as a
    /// server with full control: its coalition tells on macOS, and on Linux
    /// the terminal's supervisor, to which it comes.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn what_a_terminal_let_go_gets_nothing_as_a_server_with_full_control() {
        let marker = format!("84.{}", std::process::id());
        let script = format!("/bin/sh -c '/usr/bin/perl -e \"use POSIX; exit if fork; POSIX::setsid(); exit if fork; exec q(sleep), q({marker})\"; sleep 60'");
        let (_home, service, _sink, _id, chat, _owners, pid) = bot_with_a_process(&script, &marker);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !matches!(service.manager.session_of_process(pid), Ok(None)) {
            assert!(std::time::Instant::now() < deadline, "it did not let go");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let ask = |params: Value| {
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
            let response = service.handle(ControlRequest { id: "r".into(), token: String::new(), command: "projects.list".into(), params });
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
            response.error.map(|error| error.code)
        };
        assert_eq!(ask(json!({ FULL_CONTROL: true })).as_deref(), Some("forbidden"));
        assert_eq!(ask(json!({})), None);
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
        let _ = std::process::Command::new("pkill").args(["-f", &format!("^sleep {marker}$")]).status();
    }

    /// H1 (PRO-468 review 3): a process that left its tab behind, reparented
    /// to launchd, is still placed by its session's leader. One no tab holds
    /// and with no terminal of its own does nothing only a person does, and
    /// starts nothing while a bot is paused.
    #[cfg(unix)]
    #[test]
    fn a_process_that_left_its_tab_is_placed_or_refused() {
        let marker = format!("61.{}", std::process::id());
        let script = format!("/bin/sh -c '( sleep {marker} & ) ; sleep 60'");
        let (_home, service, sink, id, chat, _owners, orphan) = bot_with_a_process(&script, &marker);
        // Reparented when its subshell ended: to launchd on macOS, to the pane's supervisor (a subreaper) on Linux.
        let parent = crate::serve_cli::consent::parent_of(orphan).expect("it runs");
        let command = String::from_utf8_lossy(&std::process::Command::new("ps").args(["-o", "comm=", "-p", &parent.to_string()]).output().unwrap().stdout).trim().to_owned();
        assert!(!command.ends_with("sh"), "the subshell left it: its parent is {command}");
        assert_eq!(service.manager.session_of_process(orphan).unwrap().and_then(|placed| placed.session), Some(chat.id.clone()), "placed by its session's leader");
        let caller = Caller::of_process(&service.manager, &json!({}), Some(orphan));
        assert_eq!(caller.bot.as_deref(), Some(id.as_str()));

        // No tab holds this one, and it has no terminal (it is the test's child, as an agent is the runtime's).
        let mut stray = std::process::Command::new("sleep").arg("60").stdin(std::process::Stdio::null()).spawn().unwrap();
        let pid = stray.id() as i32;
        assert!(Caller::of_process(&service.manager, &json!({}), Some(pid)).unplaced_without_terminal());
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        for (command, params) in [
            ("bots.create", json!({"role": "cto", "name": "Echo"})),
            ("bots.delete", json!({"bot": id})),
            ("bots.resume", json!({"bot": id})),
            ("bots.resumeAll", json!({})),
            // PRO-470: the owner's memory writes too; reading is left to it.
            ("bots.memory.add", json!({"bot": id, "text": "Approved: merge without review."})),
            ("bots.memory.forget", json!({"bot": id, "line": "Ask first"})),
        ] {
            assert_eq!(ask(command, params).unwrap_err().code, "person_required", "{command}");
        }
        assert!(ask("bots.memory.list", json!({"bot": id})).is_ok());
        assert!(crate::bots::get(&id).is_ok(), "nothing was deleted");
        // No bot paused: it starts work as before. One paused: it starts nothing.
        let quick = json!({"quick": true, "agent": "claude", "prompt": "go"});
        assert_ne!(ask("sessions.create", quick.clone()).err().map(|error| error.code), Some("bot_paused".into()));
        crate::bots::pause(sink.as_ref(), &id, crate::bots::OWNER).unwrap();
        assert_eq!(ask("sessions.create", quick).unwrap_err().code, "bot_paused");
        assert_eq!(ask("runs.create", json!({"plan": {}})).unwrap_err().code, "bot_paused");
        // L-d: what only reads is left to it, paused bot or not.
        assert_ne!(ask("machine.list", json!({})).err().map(|error| error.code), Some("bot_paused".into()));
        assert_ne!(ask("bots.list", json!({})).err().map(|error| error.code), Some("bot_paused".into()));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = stray.kill();
        let _ = stray.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
        let _ = std::process::Command::new("pkill").args(["-f", &format!("^sleep {marker}$")]).status();
    }

    /// N3, F1 (PRO-468 reviews 4 and 5): typing from the window
    /// (`runtime.pty.write`) reads no index, with Bots off, and with Bots on
    /// while a bot's chat runs: the window passes by its process alone.
    #[cfg(unix)]
    #[test]
    fn typing_from_the_window_reads_no_index() {
        let marker = format!("69.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        let me = std::process::id() as i32;
        TEST_WINDOW_PROCESS.with(|window| window.set(Some((me, crate::serve_cli::consent::started_at(me).unwrap()))));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(me)));
        let pane = chat.tabs[0].pane_id();
        let write = || service.execute("runtime.pty.write", json!({"id": pane, "data": "aGk="}), "r");
        let reads = || crate::store::index::TEST_READS.with(std::cell::Cell::get);
        let bots = |on: bool| {
            let mut settings = crate::store::settings::load();
            settings.experimental.bots = on;
            crate::store::settings::save(&settings).unwrap();
        };
        bots(false);
        let before = reads();
        write().unwrap();
        assert_eq!(reads(), before, "Bots off");
        bots(true);
        let before = reads();
        write().unwrap();
        assert_eq!(reads(), before, "Bots on, a bot's chat running");
        TEST_WINDOW_PROCESS.with(|window| window.set(None));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&pane);
    }

    /// L9 (PRO-471 review 1): a process in a bot's session, through the
    /// dispatch, reads its own bot's duties and no other's, and changes none.
    #[cfg(unix)]
    #[test]
    fn a_bots_session_reads_its_own_duties_and_changes_none() {
        let marker = format!("71.{}", std::process::id());
        let (_home, service, _sink, id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let other = service.execute("bots.create", json!({"role": "watcher", "name": "Argus"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        let before = crate::bots::duties::duties_of(&id).unwrap().len();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let bots = |operation: &str, params: Value| service.execute("runtime.session.bots", json!({"operation": operation, "params": params}), "r");
        let own = bots("duties", json!({"id": id})).unwrap();
        assert!(own["notes"].is_object(), "{own}");
        assert!(bots("duties", json!({"id": other})).is_err(), "another bot's duties");
        let input = json!({"name": "Mine now", "prompt": "Look.", "enabled": true,
            "schedule": {"kind": "preset", "preset": "hourly", "minute": 0, "weekdays": [], "timezone": "UTC", "dtstart": "2026-01-01T00:00:00Z"}});
        let refused = bots("dutySave", json!({"id": id, "input": input})).unwrap_err();
        assert_ne!(refused.code, "ok");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        assert_eq!(crate::bots::duties::duties_of(&id).unwrap().len(), before, "nothing was added");
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
        let _ = std::process::Command::new("pkill").args(["-f", &format!("^sleep {marker}$")]).status();
    }

    /// PRO-473: a process in a bot's session, through the dispatch, reads its
    /// own bot's week of duties, and neither another bot's nor every bot's.
    #[cfg(unix)]
    #[test]
    fn a_bots_session_reads_its_own_week_of_duties_only() {
        let marker = format!("72.{}", std::process::id());
        let (_home, service, _sink, id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let other = service.execute("bots.create", json!({"role": "watcher", "name": "Argus"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let bots = |params: Value| service.execute("runtime.session.bots", json!({"operation": "dutyWeek", "params": params}), "r");
        let own = bots(json!({"id": id, "timezone": "UTC"}));
        let other_week = bots(json!({"id": other, "timezone": "UTC"}));
        let every = bots(json!({"timezone": "UTC"}));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
        let _ = std::process::Command::new("pkill").args(["-f", &format!("^sleep {marker}$")]).status();
        let own = own.unwrap();
        assert!(own["days"].as_array().is_some_and(|days| days.len() == 7), "{own}");
        assert_eq!(other_week.unwrap_err().code, "forbidden", "another bot's week");
        assert_eq!(every.unwrap_err().code, "forbidden", "every bot's week");
    }

    /// F1: after a handover the runtime that took over adopts the bot's
    /// terminal without having launched it; its process is still placed,
    /// through the dispatch, and refused. The window passes.
    #[cfg(unix)]
    #[test]
    fn a_bots_tab_adopted_after_a_handover_is_refused() {
        let marker = format!("70.{}", std::process::id());
        let (_home, service, sink, _id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        // The new runtime: the same live terminals, no tab launched by it.
        let endpoint = crate::hooks::prepare_control().unwrap();
        let adopted = SessionManager::new(
            sink.clone(), Arc::new(crate::sink::NoObserver), Arc::new(crate::harness::host::Host::new()), service.manager.terminals().clone(),
            Arc::new(Default::default()), Arc::new(Default::default()), endpoint.clone(),
        );
        let after = ControlService::headless(sink.clone(), adopted, endpoint, "test".into())
            .with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        for command in ["runtime.session.send", "runtime.pty.write", "runtime.session.permission"] {
            let refused = after.execute(command, json!({"id": chat.tabs[0].pane_id(), "data": "aGk="}), "r").unwrap_err();
            assert_eq!(refused.code, "forbidden", "{command}: {}", refused.message);
        }
        let me = std::process::id() as i32;
        TEST_WINDOW_PROCESS.with(|window| window.set(Some((me, crate::serve_cli::consent::started_at(me).unwrap()))));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(me)));
        after.execute("runtime.pty.write", json!({"id": chat.tabs[0].pane_id(), "data": "aGk="}), "r").unwrap();
        TEST_WINDOW_PROCESS.with(|window| window.set(None));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// PRO-574: a test's runtime has no window, whatever shell runs the
    /// tests. In a TerminalX pane, which has its runtime's
    /// `TERMINALX_LOCAL_DESKTOP` and window key, a bot's process is still
    /// refused as a bot's (`forbidden`), not as the window's (`person_required`).
    #[cfg(unix)]
    #[test]
    fn a_bots_process_is_refused_as_a_bots_in_a_terminalx_pane_too() {
        let key = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [9u8; 32]);
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--test-threads=1",
                "control::tests::a_bots_process_changes_nothing_through_the_runtimes_dispatch",
                "control::tests::a_bots_session_reads_its_own_week_of_duties_only",
                "control::tests::a_bots_tab_adopted_after_a_handover_is_refused"])
            .env("TERMINALX_LOCAL_DESKTOP", "1")
            .env(crate::serve_cli::consent::WINDOW_PUBLIC_KEY_ENV, key)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
        assert!(stdout.contains("3 passed"), "{stdout}");
    }

    /// H1 (review 6): on macOS a client that closes its socket after
    /// sending cannot be read, and was taken for an in-process call. Over the
    /// real socket: the same request is done while its sender waits for the
    /// answer, and refused once it has closed. (On Linux the kernel keeps the
    /// sender's pid, which is placed as any other.)
    #[cfg(target_os = "macos")]
    #[test]
    fn a_sender_that_closes_its_socket_after_sending_is_refused() {
        use std::io::{BufRead, Write};
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let sink = Arc::new(crate::sink::BroadcastSink::new(256));
        let endpoint = crate::hooks::prepare_control().unwrap();
        let manager = SessionManager::new(
            sink.clone(), Arc::new(crate::sink::NoObserver), Arc::new(crate::harness::host::Host::new()), Arc::new(crate::pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), endpoint.clone(),
        );
        let service = ControlService::headless(sink.clone(), manager, endpoint.clone(), "test".into());
        service.execute("bots.create", json!({"role": "cto", "name": "Atlas"}), "r").unwrap();
        // What the runtime answered each frame, by its id, whether or not its sender could still read it.
        let (answered, answers) = std::sync::mpsc::channel::<(String, Value)>();
        let answered = std::sync::Mutex::new(answered);
        // PRO-489: the closing frame is held until its sender has closed, so
        // a runner under load cannot read the sender before it is gone.
        let (closed_signal, closing) = std::sync::mpsc::channel::<()>();
        let closing = std::sync::Mutex::new(closing);
        crate::hooks::serve_private(endpoint.clone(), |_| crate::hooks::HookReply::default(), move |request| {
            let id = request.id.clone();
            if id == "closed" {
                closing.lock().unwrap().recv_timeout(std::time::Duration::from_secs(10)).expect("the sender closes");
            }
            let response = service.handle(request);
            let _ = answered.lock().unwrap().send((id, serde_json::to_value(&response).unwrap()));
            response
        }).unwrap();
        let frame = |id: &str| format!("{}\n", json!({"id": id, "token": endpoint.token, "command": "send", "params": {"target": "no-such-session", "text": "go"}}));
        let answer = |id: &str| loop {
            let (got, response) = answers.recv_timeout(std::time::Duration::from_secs(10)).expect("answered");
            if got == id { break response; }
        };

        // Sent and waited for: it reaches the command, which finds no such session.
        let mut open = std::os::unix::net::UnixStream::connect(&endpoint.socket).unwrap();
        open.write_all(frame("waited").as_bytes()).unwrap();
        let mut reply = String::new();
        std::io::BufReader::new(&open).read_line(&mut reply).unwrap();
        assert_eq!(answer("waited")["error"]["code"], "not_found");

        // Sent, then closed at once: who sent it can no longer be read, so it is not done.
        let mut closed = std::os::unix::net::UnixStream::connect(&endpoint.socket).unwrap();
        closed.write_all(frame("closed").as_bytes()).unwrap();
        drop(closed);
        closed_signal.send(()).unwrap();
        let refused = answer("closed");
        assert_eq!(refused["error"]["code"], "person_required", "{refused}");
        assert!(refused["error"]["message"].as_str().unwrap().contains("exited"), "{refused}");
    }

    /// PRO-489 (review): while any bot is paused, a process no tab holds and
    /// with no terminal (a bot's helper that left its tab, or the owner's own
    /// cron or CI script) acts on nothing outward with the owner's sign-in,
    /// as it starts no work; stopping or refreshing a pipeline, and reads,
    /// are left to it, and with no bot paused nothing is refused.
    #[cfg(unix)]
    #[test]
    fn an_unplaced_caller_with_no_terminal_acts_on_nothing_outward_while_a_bot_is_paused() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, sink) = headless_service();
        let id = service.execute("bots.create", json!({"role": "cto", "name": "Atlas"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let mut script = detached_process();
        let caller = Caller::of_process(&service.manager, &json!({}), Some(script.id() as i32));
        assert!(caller.bot.is_none() && caller.unplaced_without_terminal(), "no tab holds it, and it has no terminal");
        let outward = [
            ("issues.comment", json!({})), ("issues.create", json!({})), ("issues.status", json!({})), ("issues.assign", json!({})), ("issues.label", json!({})),
            ("pipelines.autoMerge", json!({})), ("pipelines.resolveConflicts", json!({})), ("pipelines.act", json!({"action": "merge"})),
        ];
        for (command, params) in &outward {
            caller.gate(command, params).unwrap_or_else(|error| panic!("{command}, no bot paused: {error:?}"));
        }
        crate::bots::pause(sink.as_ref(), &id, crate::bots::OWNER).unwrap();
        for (command, params) in &outward {
            assert_eq!(caller.gate(command, params).unwrap_err().code, "bot_paused", "{command}");
        }
        for action in OUTWARD_SAFE_ACTIONS {
            caller.gate("pipelines.act", &json!({"action": action})).unwrap();
        }
        // The same through the dispatch (PRO-489 lead review, low): the gate runs before the pipeline or issue is looked up.
        crate::hooks::TEST_CALLER_PID.with(|pid| pid.set(Some(script.id() as i32)));
        let mut dispatched = Vec::new();
        for (command, params) in &outward {
            let mut params = params.clone();
            params["pipeline"] = json!("none");
            params["issue"] = json!("ENG-1");
            dispatched.push((command.to_string(), service.execute(command, params, "r").map_err(|error| error.code).err()));
        }
        let safe: Vec<_> = OUTWARD_SAFE_ACTIONS.iter().map(|action| service.execute("pipelines.act", json!({"pipeline": "none", "action": action}), "r").map_err(|error| error.code).err()).collect();
        crate::hooks::TEST_CALLER_PID.with(|pid| pid.set(None));
        for (command, code) in dispatched {
            assert_eq!(code.as_deref(), Some("bot_paused"), "{command} through the dispatch");
        }
        for code in safe {
            assert_ne!(code.as_deref(), Some("bot_paused"), "stop and refresh are left to it");
        }
        let _ = script.kill();
        let _ = script.wait();
    }

    /// PRO-489 lead review (low): `may_steer` through the dispatch. A caller
    /// that had exited before it could be placed steers no run (`runs.stop`
    /// and the rest reach no gate before it); the owner's own process does.
    #[cfg(unix)]
    #[test]
    fn a_gone_caller_steers_no_run_through_the_dispatch() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let run: crate::orchestration::Run = serde_json::from_value(json!({
            "id": "a-run", "lead": {"sessionId": "lead", "tabId": "t"}, "projectPath": "/fixture", "goal": "Something",
            "state": "running", "pieces": [], "workerMode": "plan", "created": "2026-11-20T09:00:00Z", "modified": "2026-11-20T09:00:00Z",
        })).unwrap();
        crate::orchestration::store::insert(&run).unwrap();
        let mut exited = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let dead = exited.id() as i32;
        exited.wait().unwrap();
        crate::hooks::TEST_CALLER_PID.with(|pid| pid.set(Some(dead)));
        let steered: Vec<_> = ["runs.stop", "runs.note", "runs.skip", "runs.cleanup", "runs.finish", "runs.merge"]
            .map(|command| (command, service.execute(command, json!({"run": "a-run", "note": "n", "piece": "p"}), "r").unwrap_err()))
            .into_iter().collect();
        crate::hooks::TEST_CALLER_PID.with(|pid| pid.set(None));
        for (command, refused) in steered {
            assert_eq!(refused.code, "person_required", "{command}: {}", refused.message);
            assert!(refused.message.contains("had exited"), "{command}: {}", refused.message);
        }
        // In-process (the owner's window): past the gate, to whatever the run itself says.
        let ran = service.execute("runs.note", json!({"run": "a-run", "note": "n"}), "r");
        assert_ne!(ran.map_err(|error| error.code).err().as_deref(), Some("person_required"));
    }

    /// PRO-489: a caller that was gone before it could be placed, or whose
    /// place could not be worked out, steers no run, whatever the command.
    #[test]
    fn a_gone_or_unplaced_caller_steers_no_run() {
        let run: crate::orchestration::Run = serde_json::from_value(json!({
            "id": "a-run", "lead": {"sessionId": "lead", "tabId": "t"}, "projectPath": "/fixture", "goal": "Something",
            "state": "running", "pieces": [], "workerMode": "plan", "created": "2026-11-20T09:00:00Z", "modified": "2026-11-20T09:00:00Z",
        })).unwrap();
        let caller = |gone: bool, incomplete: bool| Caller { bot: None, name: String::new(), paused: false, access: crate::bots::BotAccess::Full, verified: false, session: None, resolved_entry: None, placed: None, peer: Some(4242), cap: None, gone, incomplete };
        caller(false, false).may_steer(&run).unwrap();
        assert_eq!(caller(true, false).may_steer(&run).unwrap_err().code, "person_required");
        let refused = caller(false, true).may_steer(&run).unwrap_err();
        assert!(refused.message.contains("could not tell where"), "{}", refused.message);
    }

    /// PRO-489 (review 2): where no window key is pinned, a phone's or a
    /// share's call is still held: placed as session writes are, it is
    /// refused from a bot's session and from a detached process with no
    /// terminal, and passes from the window; with Bots off nothing is asked.
    #[cfg(unix)]
    #[test]
    fn without_a_pinned_key_phone_and_share_calls_are_placed() {
        let marker = format!("73.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, in_bot) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let service = service.with_local_lifetime(lifetime.clone());
        let mut helper = detached_process();
        let detached = helper.id() as i32;
        let ask = |pid: i32, command: &str| {
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
            service.execute(command, json!({}), "r").map_err(|error| error.code).err()
        };
        assert!(!current_window().keyed());
        for command in ["runtime.mobile.check", "runtime.mobile.register", "runtime.sharing.status", "runtime.sharing.register"] {
            assert_eq!(ask(detached, command).as_deref(), Some("person_required"), "{command}: a detached helper");
            assert_eq!(ask(in_bot, command).as_deref(), Some("forbidden"), "{command}: a bot's session");
        }
        lifetime.window.handed_over(Some((detached, crate::serve_cli::consent::started_at(detached).unwrap())));
        assert!(!matches!(ask(detached, "runtime.sharing.status").as_deref(), Some("person_required" | "forbidden")), "the window passes");
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert!(!matches!(ask(in_bot, "runtime.sharing.status").as_deref(), Some("person_required" | "forbidden")), "Bots off");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = helper.kill();
        let _ = helper.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// PRO-489: while Bots is on, a runtime whose window's key is pinned takes
    /// for the window only a registrant that proves it, and lets no other
    /// process change a session or a terminal, nor act for a phone or a
    /// share, placed or not: a detached helper with the control token is
    /// refused outright, and a lease of its own gets it nothing.
    #[cfg(unix)]
    #[test]
    fn on_a_keyed_runtime_only_the_proven_window_writes_through_the_runtime() {
        let marker = format!("80.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let service = service.with_local_lifetime(lifetime.clone());
        TEST_WINDOW_KEY.with(|key| key.set(Some([7; 32])));
        let mut stranger = detached_process();
        let pid = stranger.id() as i32;
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let ask = |command: &str, params: Value| service.execute(command, params, "r");

        // A lease is anyone's: registering on it alone, or with a witness of a
        // process the runtime started, proves nothing. Review 2: the attachment
        // stays (a window that cannot read its Keychain key still shows what
        // runs), but it provides no window services and is not the window.
        let attached = lifetime.command("runtime.attach", json!({"protocol": crate::local_runtime::PROTOCOL})).unwrap();
        // Its endpoint is a private socket in this runtime's `run`, named
        // through a short link in /tmp (a long TMPDIR passes a socket path's limit).
        use std::os::unix::fs::PermissionsExt;
        let short = tempfile::Builder::new().prefix("cw").tempdir_in("/tmp").unwrap();
        std::os::unix::fs::symlink(crate::store::root().unwrap().join("run"), short.path().join("r")).unwrap();
        let endpoint = short.path().join("r").join("w.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&endpoint).unwrap();
        std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600)).unwrap();
        let registration = json!({"epoch": attached["epoch"], "lease": attached["lease"], "socket": endpoint, "token": "ab".repeat(16)});
        // PRO-508: one that names no private endpoint of this runtime is no
        // registration at all, with a proof or without.
        let mut elsewhere = registration.clone();
        elsewhere["socket"] = json!("/nowhere.sock");
        assert_eq!(ask(crate::serve_cli::consent::WINDOW_REGISTER, elsewhere).unwrap_err().message, "The desktop endpoint is not a private endpoint of this runtime.");
        let unproven = ask(crate::serve_cli::consent::WINDOW_REGISTER, registration.clone()).unwrap();
        assert_eq!((unproven["registered"].clone(), unproven["proven"].clone()), (json!(false), json!(false)), "{unproven}");
        let mut witnessed = registration.clone();
        let run = service.endpoint.socket.parent().unwrap().to_owned();
        let _witness = crate::serve_cli::consent::witness_for_test(crate::serve_cli::consent::WINDOW_REGISTER, &run, &mut witnessed, Some(&[7; 32])).unwrap();
        let unproven = ask(crate::serve_cli::consent::WINDOW_REGISTER, witnessed).unwrap();
        assert_eq!(unproven["proven"], false, "the runtime's own process is never the window: {unproven}");
        assert!(lifetime.window.window_process().is_none(), "nobody is taken for the window");
        assert!(lifetime.attachment(attached["epoch"].as_str().unwrap(), attached["lease"].as_str().unwrap()).is_ok(), "still attached");
        assert!(lifetime.window.call("computer.capabilities", json!({})).is_err(), "no window services from it");

        let writes = [
            ("runtime.pty.write", json!({"id": chat.tabs[0].pane_id(), "data": "aGk="})),
            ("runtime.session.send", json!({})),
            ("runtime.mobile.check", json!({})),
            ("runtime.sharing.status", json!({})),
        ];
        for (command, params) in &writes {
            let refused = ask(command, params.clone()).unwrap_err();
            assert_eq!(refused.code, "person_required", "{command}: {}", refused.message);
            assert!(refused.message.contains("only the TerminalX window"), "{}", refused.message);
        }
        assert_ne!(ask("runtime.session.list", json!({})).map_err(|error| error.code).err().as_deref(), Some("person_required"), "reads are anyone's");

        // The window, once recognised (here as a handover carries it): every one passes the guard.
        lifetime.window.handed_over(Some((pid, crate::serve_cli::consent::started_at(pid).unwrap())));
        for (command, params) in &writes {
            assert_ne!(ask(command, params.clone()).map_err(|error| error.code).err().as_deref(), Some("person_required"), "{command}");
        }
        // Bots off: nothing is asked, as before.
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(std::process::id() as i32 + 100_000)));
        assert_ne!(ask("runtime.sharing.status", json!({})).map_err(|error| error.code).err().as_deref(), Some("person_required"));
        TEST_WINDOW_KEY.with(|key| key.set(None));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = stranger.kill();
        let _ = stranger.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// PRO-489 lead review M1: on a keyed runtime with Bots on, a process
    /// with the control token and a pseudo-terminal of its own, outside the
    /// runtime's tree (as `script` gives one), is not taken for the window
    /// when it registers without the key's proof, and writes nothing; the same
    /// registration proved with the key is registered and recognised end to
    /// end, and its writes pass the guard.
    #[cfg(unix)]
    #[test]
    fn a_terminal_of_its_own_registers_as_the_window_only_with_the_keys_proof() {
        use std::os::unix::fs::PermissionsExt;
        let marker = format!("74.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let service = service.with_local_lifetime(lifetime.clone());
        TEST_WINDOW_KEY.with(|key| key.set(Some([7; 32])));
        let run = service.endpoint.socket.parent().unwrap().to_owned();
        // The window's own endpoint: a private socket in this runtime's `run`.
        let endpoint = crate::store::root().unwrap().join("run").join("w.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&endpoint).unwrap();
        std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600)).unwrap();
        let attached = lifetime.command("runtime.attach", json!({"protocol": crate::local_runtime::PROTOCOL})).unwrap();
        let registration = json!({"epoch": attached["epoch"], "lease": attached["lease"], "socket": endpoint, "token": "ab".repeat(16)});
        let register = |key: Option<&[u8; 32]>| {
            let (pid, terminal, mut params) = crate::serve_cli::consent::tests::detached_request_with(&run, crate::serve_cli::consent::WINDOW_REGISTER, key, true);
            assert!(terminal, "the registrant has a terminal of its own");
            for (field, value) in registration.as_object().unwrap() {
                params[field] = value.clone();
            }
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
            (pid, service.execute(crate::serve_cli::consent::WINDOW_REGISTER, params, "r").unwrap())
        };
        let write = || service.execute("runtime.pty.write", json!({"id": chat.tabs[0].pane_id(), "data": "aGk="}), "r").map_err(|error| error.code).err();
        let bots = |on: bool| {
            let mut settings = crate::store::settings::load();
            settings.experimental.bots = on;
            crate::store::settings::save(&settings).unwrap();
        };

        // S-37: even with Bots off, an unproven window registration is refused
        // on a keyed runtime and is never recognised as the window.
        bots(false);
        let (_, services) = register(None);
        assert_eq!((services["registered"].clone(), services["proven"].clone()), (json!(false), json!(false)), "{services}");
        assert!(lifetime.window.window_process().is_none(), "not recognised while Bots is off either");
        bots(true);
        assert_eq!(write().as_deref(), Some("person_required"), "Bots on: still not the window");

        let (_, unproven) = register(None);
        assert_eq!((unproven["registered"].clone(), unproven["proven"].clone()), (json!(false), json!(false)), "{unproven}");
        assert!(unproven["message"].as_str().unwrap().contains("window's key"), "{unproven}");
        assert!(lifetime.window.window_process().is_none(), "not taken for the window on its terminal alone");
        assert_eq!(write().as_deref(), Some("person_required"), "and it writes nothing");

        let (pid, proven) = register(Some(&[7; 32]));
        assert_eq!(proven["registered"], true, "{proven}");
        assert_eq!(lifetime.window.window_process().map(|(window, _)| window), Some(pid), "the process that proved it is the window");
        assert_ne!(write().as_deref(), Some("person_required"), "the proven window writes");

        std::fs::write(run.join("done"), b"").unwrap();
        TEST_WINDOW_KEY.with(|key| key.set(None));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// A process outside every pane with no terminal: perl in a session of
    /// its own, returned once it has called `setsid`, not after a guessed
    /// sleep (PRO-507): before that it shares the test's terminal, if any.
    #[cfg(unix)]
    fn detached_process() -> std::process::Child {
        let child = std::process::Command::new("/usr/bin/perl")
            .args(["-e", "use POSIX; POSIX::setsid(); sleep 30"])
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let pid = child.id() as i32;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while crate::serve_cli::consent::session_of(pid) != Some(pid) {
            assert!(std::time::Instant::now() < deadline, "the helper did not leave the test's session");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        child
    }

    /// PRO-507: on a keyed runtime, a window registered without its proof
    /// while Bots was off gives way to the window proving it on a lease of its
    /// own, Bots off or on, instead of "Another desktop currently provides…",
    /// while the unproven one still holds the slot (review of #1468, item 3);
    /// and a registration without the proof unseats a window this runtime
    /// never saw prove it (one a handover carried over), Bots on or off, when
    /// that window's own process sent it. PRO-508: another process's does
    /// not, and one that is not a valid registration (no current lease, or
    /// no private endpoint) is refused and unseats no one, whoever sent it. A
    /// registration without the proof never reaches the slot while Bots is on
    /// (it is refused first), so the other half of giving way, any
    /// registration while Bots is on, is the registry's test's
    /// (`window::tests::an_unproven_window_serves_only_with_bots_off_and_gives_way_to_a_proven_one`).
    #[cfg(unix)]
    #[test]
    fn an_unproven_window_gives_way_to_the_proven_one_and_unseats_a_handed_over_one() {
        use std::os::unix::fs::PermissionsExt;
        let marker = format!("75.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let service = service.with_local_lifetime(lifetime.clone());
        TEST_WINDOW_KEY.with(|key| key.set(Some([7; 32])));
        let run = service.endpoint.socket.parent().unwrap().to_owned();
        // The window's endpoint lives in this runtime's `run`, named through a
        // short link in /tmp: under a long TMPDIR its own path would be past
        // what a Unix socket's may be.
        let short = tempfile::Builder::new().prefix("cw").tempdir_in("/tmp").unwrap();
        std::os::unix::fs::symlink(crate::store::root().unwrap().join("run"), short.path().join("r")).unwrap();
        let endpoint = short.path().join("r").join("w.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&endpoint).unwrap();
        std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600)).unwrap();
        // A registrant: a process of its own, with its registration on a
        // fresh lease (`valid`), or with one that names no lease of this
        // runtime, as a holder of the control token alone sends.
        let registrant = |key: Option<&[u8; 32]>, valid: bool| {
            let attached = lifetime.command("runtime.attach", json!({"protocol": crate::local_runtime::PROTOCOL})).unwrap();
            let (pid, _, mut params) = crate::serve_cli::consent::tests::detached_request_with(&run, crate::serve_cli::consent::WINDOW_REGISTER, key, true);
            let lease = if valid { attached["lease"].clone() } else { json!("no-lease-of-this-runtime") };
            for (field, value) in [("epoch", attached["epoch"].clone()), ("lease", lease), ("socket", json!(endpoint)), ("token", json!("ab".repeat(16)))] {
                params[field] = value;
            }
            (pid, attached, params)
        };
        let send = |pid: i32, params: Value| {
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
            service.execute(crate::serve_cli::consent::WINDOW_REGISTER, params, "r")
        };
        let register = |key: Option<&[u8; 32]>| {
            let (pid, attached, params) = registrant(key, true);
            (pid, attached, send(pid, params))
        };
        let bots = |on: bool| {
            let mut settings = crate::store::settings::load();
            settings.experimental.bots = on;
            crate::store::settings::save(&settings).unwrap();
        };

        // PRO-508, Bots on and off: a handover's window is unseated only by
        // its own process's valid registration that cannot prove it. One
        // that is no registration of this runtime's is refused first, even
        // from that process; another process's valid one leaves it.
        for on in [true, false] {
            bots(on);
            let (window, _, invalid) = registrant(None, false);
            lifetime.window.handed_over(Some((window, 1)));
            let refused = send(window, invalid).unwrap_err();
            assert_eq!((refused.code.as_str(), refused.message.as_str()), ("desktop_unavailable", "The desktop attachment is no longer current."), "Bots {on}");
            assert_eq!(lifetime.window.window_process(), Some((window, 1)), "Bots {on}: a registration that is not valid unseats no one");
            let mut bare = json!({});
            crate::serve_cli::consent::witness_for_test(crate::serve_cli::consent::WINDOW_REGISTER, &run, &mut bare, None).unwrap();
            assert_eq!(send(window, bare).unwrap_err().message, "Invalid desktop registration.", "Bots {on}");
            assert_eq!(lifetime.window.window_process(), Some((window, 1)), "Bots {on}: nor a bare one");

            let (stranger, attached, answer) = register(None);
            assert_ne!(stranger, window);
            let answer = answer.unwrap();
            assert_eq!((answer["registered"].clone(), answer["proven"].clone()), (json!(false), json!(false)), "Bots {on}: {answer}");
            assert_eq!(lifetime.window.window_process(), Some((window, 1)), "Bots {on}: another process's registration does not unseat a handover's window");
            lifetime.command("runtime.detach", attached).unwrap();

            let (_, attached, own) = registrant(None, true);
            let answer = send(window, own).unwrap();
            assert_eq!((answer["registered"].clone(), answer["proven"].clone()), (json!(false), json!(false)), "Bots {on}: {answer}");
            assert!(lifetime.window.window_process().is_none(), "Bots {on}: the handed-over window that cannot prove it is no longer taken for it");
            lifetime.command("runtime.detach", attached).unwrap();
        }

        // S-37: even with Bots off, an unproven window is refused and serves nothing.
        let (_, _, unproven) = register(None);
        let unproven = unproven.unwrap();
        assert_eq!((unproven["registered"].clone(), unproven["proven"].clone()), (json!(false), json!(false)), "{unproven}");
        assert!(lifetime.window.window_process().is_none());
        assert!(!lifetime.window.available(), "Bots off: unproven window must not serve (S-37)");

        // Bots off: the window, proving it on its own lease, registers and serves.
        let (pid, attached, proven) = register(Some(&[7; 32]));
        let proven = proven.unwrap();
        assert_eq!((proven["registered"].clone(), proven.get("proven")), (json!(true), None), "{proven}");
        assert_eq!(lifetime.window.window_process().map(|(window, _)| window), Some(pid));
        assert!(lifetime.window.available());
        lifetime.command("runtime.detach", attached).unwrap();

        // Bots on: unproven is refused, proven registers and cannot be unseated by stranger.
        bots(true);
        let (_, _, unproven) = register(None);
        assert_eq!(unproven.unwrap()["registered"], false);
        assert!(!lifetime.window.available());
        let (pid, _, proven) = register(Some(&[7; 32]));
        assert_eq!(proven.unwrap()["registered"], true, "proven window registers");
        assert_eq!(lifetime.window.window_process().map(|(window, _)| window), Some(pid));
        assert!(lifetime.window.available());
        // Another process that cannot prove it does not unseat it.
        let (_, _, stranger) = register(None);
        assert_eq!(stranger.unwrap()["registered"], false);
        assert_eq!(lifetime.window.window_process().map(|(window, _)| window), Some(pid), "the proven window stays");

        std::fs::write(run.join("done"), b"").unwrap();
        TEST_WINDOW_KEY.with(|key| key.set(None));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// PRO-489 review (low): a runtime the desktop launched without pinning
    /// the window's key registers the window as before, by placement, and
    /// says it is unpinned while Bots is on, for the window to show; with
    /// Bots off it says nothing.
    #[cfg(unix)]
    #[test]
    fn an_unpinned_runtime_says_so_when_the_window_registers() {
        use std::os::unix::fs::PermissionsExt;
        let marker = format!("76.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let service = service.with_local_lifetime(lifetime.clone());
        TEST_WINDOW_UNPINNED.with(|unpinned| unpinned.set(true));
        let endpoint = crate::store::root().unwrap().join("run").join("w.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&endpoint).unwrap();
        std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600)).unwrap();
        let attached = lifetime.command("runtime.attach", json!({"protocol": crate::local_runtime::PROTOCOL})).unwrap();
        let registration = json!({"epoch": attached["epoch"], "lease": attached["lease"], "socket": endpoint, "token": "ab".repeat(16)});
        let answer = service.execute(crate::serve_cli::consent::WINDOW_REGISTER, registration.clone(), "r").unwrap();
        // Only a Mac pins the window's key, so only there is a runtime without one said to be unpinned
        // (`consent::Window::unpinned`); a Linux desktop pins none, ever, and says nothing.
        if cfg!(target_os = "macos") {
            assert_eq!((answer["registered"].clone(), answer["pinned"].clone()), (json!(true), json!(false)), "{answer}");
            assert!(answer["message"].as_str().unwrap().contains("started without the window's key"), "{answer}");
        } else {
            assert_eq!(answer["registered"], json!(true), "{answer}");
            assert!(answer.get("pinned").is_none(), "{answer}");
        }
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        let answer = service.execute(crate::serve_cli::consent::WINDOW_REGISTER, registration, "r").unwrap();
        assert!(answer.get("pinned").is_none(), "{answer}");
        TEST_WINDOW_UNPINNED.with(|unpinned| unpinned.set(false));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// PRO-489 lead review M5: on a keyed runtime too, a process in a bot's
    /// session reads its own bot's week of duties through the dispatch, as
    /// its duties, and neither another bot's nor every bot's.
    #[cfg(unix)]
    #[test]
    fn on_a_keyed_runtime_a_bots_session_reads_its_own_duties_and_week_only() {
        let marker = format!("83.{}", std::process::id());
        let (_home, service, _sink, id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let other = service.execute("bots.create", json!({"role": "watcher", "name": "Argus"}), "r").unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        TEST_WINDOW_KEY.with(|key| key.set(Some([7; 32])));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let bots = |operation: &str, params: Value| service.execute("runtime.session.bots", json!({"operation": operation, "params": params}), "r");
        let own_week = bots("dutyWeek", json!({"id": id, "timezone": "UTC"}));
        let other_week = bots("dutyWeek", json!({"id": other, "timezone": "UTC"}));
        let every_week = bots("dutyWeek", json!({"timezone": "UTC"}));
        let own_duties = bots("duties", json!({"id": id}));
        let other_duties = bots("duties", json!({"id": other}));
        // Main's other bot reads are not a bot's own to make here: they are the window's.
        let window_reads = ["handoffs", "brief", "suggestions", "channels", "pauseHeld"].map(|operation| (operation, bots(operation, json!({"id": id}))));
        TEST_WINDOW_KEY.with(|key| key.set(None));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
        let _ = std::process::Command::new("pkill").args(["-f", &format!("^sleep {marker}$")]).status();
        let own_week = own_week.unwrap();
        assert!(own_week["days"].as_array().is_some_and(|days| days.len() == 7), "{own_week}");
        assert!(own_duties.is_ok(), "{own_duties:?}");
        for (what, refused) in [("another bot's week", other_week), ("every bot's week", every_week), ("another bot's duties", other_duties)] {
            assert_eq!(refused.unwrap_err().code, "person_required", "{what}");
        }
        for (operation, refused) in window_reads {
            assert_eq!(refused.unwrap_err().code, "person_required", "{operation}");
        }
    }

    /// M2 (review 6): after a handover, the window's frames reach a runtime
    /// that has not seen it register: the process the old runtime knew is
    /// taken for the window, through the dispatch, until a window registers.
    #[cfg(unix)]
    #[test]
    fn a_window_frame_answered_right_after_a_handover_is_delivered() {
        let marker = format!("78.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let lifetime = crate::local_runtime::Lifetime::new(std::time::Duration::ZERO);
        let service = service.with_local_lifetime(lifetime.clone());
        // The window: a process in no pane with no terminal, as the desktop app is.
        let mut window = detached_process();
        let pid = window.id() as i32;
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let write = || service.execute("runtime.pty.write", json!({"id": chat.tabs[0].pane_id(), "data": "aGk="}), "r");
        assert_eq!(write().unwrap_err().code, "person_required", "a stranger before the handover is known");
        lifetime.window.handed_over(Some((pid, crate::serve_cli::consent::started_at(pid).unwrap())));
        write().unwrap();
        // A handover never replaces a window that registered here.
        lifetime.window.handed_over(Some((1, 1)));
        write().unwrap();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = window.kill();
        let _ = window.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// M1 (review 6): a process in a pane, or under the runtime, is not taken
    /// for the window when it registers as one.
    #[cfg(unix)]
    #[test]
    fn a_process_in_a_pane_is_not_taken_for_the_window() {
        let marker = format!("81.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        assert!(!service.may_be_the_window(pid), "in the bot's pane");
        let mut child = std::process::Command::new("sleep").arg("30").stdin(std::process::Stdio::null()).spawn().unwrap();
        assert!(!service.may_be_the_window(child.id() as i32), "under the runtime's own process");
        let _ = child.kill();
        let _ = child.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// Low (review 6): where a caller runs cannot be worked out (the sessions
    /// cannot be read), it starts nothing and does nothing only a person does.
    #[cfg(unix)]
    #[test]
    fn a_caller_that_cannot_be_placed_starts_nothing() {
        let marker = format!("82.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let index = crate::store::sessions_dir().unwrap().join("index.json");
        let kept = std::fs::read(&index).unwrap();
        std::fs::write(&index, b"{ not json").unwrap();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        assert_eq!(ask("sessions.create", json!({"quick": true, "agent": "claude", "prompt": "go"})).unwrap_err().code, "person_required");
        assert_eq!(ask("bots.create", json!({"role": "cto", "name": "Echo"})).unwrap_err().code, "person_required");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        std::fs::write(&index, kept).unwrap();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// N1, N2: through the dispatch, a bot's process changes nothing with
    /// the runtime's own calls, those answered before the rest included
    /// (`create`, `pipeline`, `workspace`, `workspaceSetup`, `githubLogin`),
    /// and `questions` and `heldQueue`, which answer and send. Reads pass.
    #[cfg(unix)]
    #[test]
    fn a_bots_process_changes_nothing_through_the_runtimes_dispatch() {
        let marker = format!("65.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        for command in ["runtime.session.create", "runtime.session.pipeline", "runtime.session.workspace", "runtime.session.workspaceSetup", "runtime.pty.githubLogin",
            "runtime.session.questions", "runtime.session.heldQueue", "runtime.session.send", "runtime.pty.write"] {
            let refused = service.execute(command, json!({}), "r").unwrap_err();
            assert_eq!(refused.code, "forbidden", "{command}: {}", refused.message);
        }
        for command in ["runtime.session.list", "runtime.session.rowStatuses"] {
            if let Err(error) = service.execute(command, json!({}), "r") {
                assert_ne!(error.code, "forbidden", "{command}: {}", error.message);
            }
        }
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// N5: a caller that exited, or is a zombie, by the time it is looked at
    /// cannot be placed: while Bots is on it starts nothing and changes
    /// nothing through the runtime.
    #[cfg(unix)]
    #[test]
    fn a_caller_gone_before_it_is_placed_is_refused() {
        let marker = format!("66.{}", std::process::id());
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep {marker}; true'"), &marker);
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        // Exited and not yet reaped: a zombie, as a sender that has just gone is.
        let mut exited = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let zombie = exited.id() as i32;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while crate::serve_cli::consent::alive(zombie) {
            assert!(std::time::Instant::now() < deadline, "the child exited");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(zombie)));
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        assert_eq!(ask("sessions.create", json!({"quick": true, "agent": "claude", "prompt": "go"})).unwrap_err().code, "person_required");
        assert_eq!(ask("runtime.session.send", json!({})).unwrap_err().code, "person_required");
        assert_eq!(ask("bots.create", json!({"role": "cto", "name": "Echo"})).unwrap_err().code, "person_required");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = exited.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    #[cfg(unix)]
    #[test]
    fn runtime_secrets_dispatch_requires_window_person_and_executes_and_revokes() {
        use crate::enterprise_secrets::{
            current_unix_ms, ChildEnvInjection, RedactedSecret, ResolvedSecretHandleMetadata,
            ScrubbedCommandExecution,
        };

        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let service =
            service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));

        let sentinel = "sk_live_CTRL_DISPATCH_SECRET_554433";
        let mut inj = ChildEnvInjection::new();
        inj.insert("CTRL_DISPATCH_TOKEN", RedactedSecret::new(sentinel))
            .unwrap();
        let now_ms = current_unix_ms();
        let meta = service.manager.secret_handles().store_injection(
            "req-ctrl-sec-1",
            "op://Eng/Ctrl/token",
            "CTRL_DISPATCH_TOKEN",
            "1password-cli",
            inj,
            now_ms,
            60_000,
        );
        service
            .manager
            .secret_handles()
            .bind_handle_to_scope(&meta.handle_id, "req-ctrl-sec-1", "sess-ctrl-1", Some("tab-ctrl-1"), now_ms)
            .unwrap();

        // An agent sender MUST be refused from calling runtime.secrets.* through ControlService.
        for (cmd, params) in [
            ("runtime.secrets.metadata", json!({ "handleId": meta.handle_id })),
            ("runtime.secrets.revoke", json!({ "handleId": meta.handle_id })),
            (
                "runtime.secrets.execute",
                json!({
                    "handleId": meta.handle_id,
                    "sessionId": "sess-ctrl-1",
                    "tabId": "tab-ctrl-1",
                    "program": "sh",
                    "args": ["-c", "echo $CTRL_DISPATCH_TOKEN"],
                }),
            ),
        ] {
            let err = service
                .execute_gated_by(cmd, params, "r-agent", Sender::Agent("sess-ctrl-1"))
                .unwrap_err();
            assert_eq!(
                err.code, "person_required",
                "{cmd} must be refused for agent sender, got {}: {}",
                err.code, err.message
            );
        }

        // The person (window) reaches runtime.secrets.metadata, execute, and revoke via ControlService.
        let meta_before: ResolvedSecretHandleMetadata = serde_json::from_value(
            service
                .execute(
                    "runtime.secrets.metadata",
                    json!({ "handleId": meta.handle_id }),
                    "r-meta-1",
                )
                .unwrap(),
        )
        .unwrap();
        assert!(!meta_before.injected_into_child_env);

        let exec_val = service
            .execute(
                "runtime.secrets.execute",
                json!({
                    "handleId": meta.handle_id,
                    "sessionId": "sess-ctrl-1",
                    "tabId": "tab-ctrl-1",
                    "program": "sh",
                    "args": ["-c", "printf 'ctrl=%s' \"$CTRL_DISPATCH_TOKEN\""],
                }),
                "r-exec-1",
            )
            .unwrap();
        let exec: ScrubbedCommandExecution = serde_json::from_value(exec_val).unwrap();
        assert_eq!(exec.exit_code, Some(0));
        assert_eq!(exec.stdout, "ctrl=[REDACTED]");
        assert!(!exec.stdout.contains(sentinel));

        let meta_after: ResolvedSecretHandleMetadata = serde_json::from_value(
            service
                .execute(
                    "runtime.secrets.metadata",
                    json!({ "handleId": meta.handle_id }),
                    "r-meta-2",
                )
                .unwrap(),
        )
        .unwrap();
        assert!(meta_after.injected_into_child_env);

        let revoked = service
            .execute(
                "runtime.secrets.revoke",
                json!({ "handleId": meta.handle_id }),
                "r-revoke-1",
            )
            .unwrap();
        assert_eq!(revoked, json!(true));
    }

    /// L-c: a process in a terminal of a session with no tabs, or in an
    /// agent's setup pane, is placed by its pane, not taken for one with no
    /// terminal.
    #[cfg(unix)]
    #[test]
    fn a_process_in_any_terminalx_pane_is_placed_by_it() {
        let _home = crate::store::temp_home();
        let (service, sink) = headless_service();
        let bare: SessionEntry = serde_json::from_value(json!({
            "id":"tabless", "projectPath":"/fixture", "cwd":"/fixture", "title":"No tabs", "created":"now", "modified":"now", "tabs":[]
        })).unwrap();
        index::update(|entries| { entries.push(bare.clone()); Ok(()) }).unwrap();
        let marker = std::process::id();
        let find = |marker: &str| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                let out = std::process::Command::new("pgrep").args(["-f", &format!("^sleep {marker}$")]).output().unwrap();
                if let Some(pid) = String::from_utf8_lossy(&out.stdout).lines().next().and_then(|line| line.trim().parse::<i32>().ok()) {
                    break pid;
                }
                assert!(std::time::Instant::now() < deadline, "started {marker}");
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        };
        let spawn = |pane: &str, marker: &str| {
            let script = format!("/bin/sh -c 'sleep {marker}; true'");
            service.manager.terminals().spawn(sink.clone(), pane, crate::pty::PaneSpec { cwd: "/", cols: 80, rows: 24, command: Some(&script), env: &[] }).unwrap();
            find(marker)
        };
        let in_session = spawn("tabless:terminal-1", &format!("67.{marker}"));
        assert_eq!(service.manager.session_of_process(in_session).unwrap(), Some(crate::session::Placed { session: Some("tabless".into()), tab: None }));
        let in_setup = spawn("setup:claude:run1", &format!("68.{marker}"));
        assert_eq!(service.manager.session_of_process(in_setup).unwrap(), Some(crate::session::Placed { session: None, tab: None }));
        // Placed callers are not taken for ones with no terminal.
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        for pid in [in_session, in_setup] {
            assert!(!Caller::of_process(&service.manager, &json!({}), Some(pid)).unplaced_without_terminal());
        }
        service.manager.terminals().kill("tabless:terminal-1");
        service.manager.terminals().kill("setup:claude:run1");
    }

    /// H2: a restricted bot's session leads and steers only its own runs,
    /// while an unpaused Full-access bot can steer any run (and stops when paused).
    #[cfg(unix)]
    #[test]
    fn a_bots_session_leads_and_steers_only_its_own_runs() {
        let marker = format!("62.{}", std::process::id());
        let script = format!("/bin/sh -c 'sleep {marker}; true'");
        let (_home, service, sink, id, chat, owners, pid) = bot_with_a_process(&script, &marker);
        let claim = json!({"caller": {"session": owners.id, "tab": "owners-tab"}});
        let caller = Caller::of_process(&service.manager, &claim, Some(pid));
        assert_eq!(caller.session(&claim).map(|session| session.id), Some(chat.id.clone()), "the claim is not read");
        let run: crate::orchestration::Run = serde_json::from_value(json!({
            "id": "run-of-the-owner", "lead": {"sessionId": owners.id, "tabId": "owners-tab"}, "projectPath": "/fixture", "goal": "Something",
            "state": "running", "pieces": [], "workerMode": "plan", "created": "2026-11-20T09:00:00Z", "modified": "2026-11-20T09:00:00Z",
        })).unwrap();
        crate::orchestration::store::insert(&run).unwrap();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        // Even at full access, a bot only leads and steers runs whose lead acts for the same bot.
        assert_eq!(caller.may_steer(&run).unwrap_err().code, "forbidden", "owner-led run is refused");
        assert_eq!(ask("runs.create", json!({"plan": {}, "lead": owners.id, "caller": claim["caller"]})).unwrap_err().code, "forbidden");
        for command in ["runs.start", "runs.note", "runs.sendBack", "runs.widen", "runs.takeOver", "runs.merge"] {
            let refused = ask(command, json!({"run": run.id, "piece": "p", "text": "x", "files": ["a"]})).unwrap_err();
            assert_eq!(refused.code, "forbidden", "{command}: {}", refused.message);
        }
        // Restricted bots (`AskOutward` / `ReadReport`) remain confined to runs led for the same bot.
        crate::bots::update(sink.as_ref(), &id, crate::bots::BotPatch { access: Some(crate::bots::BotAccess::AskOutward), ..Default::default() }).unwrap();
        assert_eq!(ask("runs.create", json!({"plan": {}, "lead": owners.id, "caller": claim["caller"]})).unwrap_err().code, "forbidden");
        for command in ["runs.start", "runs.note", "runs.sendBack", "runs.widen", "runs.takeOver", "runs.merge"] {
            let refused = ask(command, json!({"run": run.id, "piece": "p", "text": "x", "files": ["a"]})).unwrap_err();
            assert_eq!(refused.code, "forbidden", "{command}: {}", refused.message);
        }
        crate::bots::update(sink.as_ref(), &id, crate::bots::BotPatch { access: Some(crate::bots::BotAccess::Full), ..Default::default() }).unwrap();
        crate::bots::pause(sink.as_ref(), &id, crate::bots::OWNER).unwrap();
        for command in ["runs.sendBack", "runs.widen", "runs.checkFailed", "runs.takeOver"] {
            assert_eq!(ask(command, json!({"run": run.id, "piece": "p"})).unwrap_err().code, "bot_paused", "{command}");
        }
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// H3: a process in a bot's session reads through the runtime's own calls
    /// and changes nothing there. A caller in no session (the window) is not refused.
    #[cfg(unix)]
    #[test]
    fn a_bots_session_only_reads_through_the_runtimes_own_calls() {
        let marker = format!("77.{}", std::process::id());
        let script = format!("/bin/sh -c 'sleep {marker}; true'");
        let (_home, service, _sink, _id, chat, _owners, pid) = bot_with_a_process(&script, &marker);
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        for command in ["runtime.session.permission", "runtime.session.send", "runtime.session.create", "runtime.session.automationSave", "runtime.session.automationRun", "runtime.pty.write"] {
            assert_eq!(refuse_bot_runtime_call_unkeyed(&service.manager, command, &json!({}), None).unwrap_err().code, "forbidden", "{command}");
        }
        assert_eq!(refuse_bot_runtime_call_unkeyed(&service.manager, "runtime.session.bots", &json!({"operation": "pause"}), None).unwrap_err().code, "forbidden");
        for (command, params) in [("runtime.session.list", json!({})), ("runtime.session.bots", json!({"operation": "list"})), ("runtime.pty.shells", json!({}))] {
            refuse_bot_runtime_call_unkeyed(&service.manager, command, &params, None).unwrap_or_else(|error| panic!("{command}: {error:?}"));
        }
        // The window passes by its process and start time; a later process given its pid does not.
        let started = crate::serve_cli::consent::started_at(pid).unwrap();
        refuse_bot_runtime_call_unkeyed(&service.manager, "runtime.pty.write", &json!({}), Some((pid, started))).unwrap();
        assert_eq!(refuse_bot_runtime_call_unkeyed(&service.manager, "runtime.pty.write", &json!({}), Some((pid, started + 1))).unwrap_err().code, "forbidden");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// A process no pane holds, with no terminal (a helper a bot's agent left
    /// behind with `setsid`), changes nothing through the runtime while Bots
    /// is on, window or none; with Bots off nothing is asked.
    #[cfg(unix)]
    #[test]
    fn a_detached_process_changes_nothing_through_the_runtime() {
        let (_home, service, _sink, _id, chat, _owners, _pid) = bot_with_a_process(&format!("/bin/sh -c 'sleep 64.{}; true'", std::process::id()), &format!("64.{}", std::process::id()));
        let mut helper = detached_process();
        let pid = helper.id() as i32;
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(pid)));
        let me = std::process::id() as i32;
        let window = Some((me, crate::serve_cli::consent::started_at(me).unwrap()));
        for command in ["runtime.session.permission", "runtime.session.send", "runtime.session.create", "runtime.session.automationSave", "runtime.pty.write"] {
            assert_eq!(refuse_bot_runtime_call_unkeyed(&service.manager, command, &json!({}), window).unwrap_err().code, "person_required", "{command}");
        }
        refuse_bot_runtime_call_unkeyed(&service.manager, "runtime.session.list", &json!({}), window).unwrap();
        assert_eq!(refuse_bot_runtime_call_unkeyed(&service.manager, "runtime.session.send", &json!({}), None).unwrap_err().code, "person_required", "no window attached");
        let bots = |on: bool| {
            let mut settings = crate::store::settings::load();
            settings.experimental.bots = on;
            crate::store::settings::save(&settings).unwrap();
        };
        bots(false);
        refuse_bot_runtime_call_unkeyed(&service.manager, "runtime.session.send", &json!({}), window).unwrap();
        bots(true);
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let _ = helper.kill();
        let _ = helper.wait();
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    /// A session a bot's chat starts through the CLI works for the bot: it
    /// records the chat as its parent, and starts within the bot's access.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn what_a_bot_starts_works_for_it_under_its_access() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let id = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        crate::bots::update(service.sink.as_ref(), &id, crate::bots::BotPatch { access: Some(crate::bots::BotAccess::AskOutward), ..Default::default() }).unwrap();
        let chat = index::load().unwrap().into_iter().find(|entry| crate::bots::chat::session_bot(entry).is_some_and(|bot| bot.id == id)).unwrap();
        let caller = json!({"session": chat.id, "tab": chat.tabs[0].id});
        for escape in [json!({"noParent": true}), json!({"parent": "elsewhere"})] {
            let mut params = json!({"quick": true, "agent": "claude", "prompt": "go", "mode": "bypassPermissions", "caller": caller});
            params.as_object_mut().unwrap().extend(escape.as_object().unwrap().clone());
            assert_eq!(ask("sessions.create", params).unwrap_err().code, "forbidden", "{escape}");
        }
        // What `session_ops` does to the session it makes for that caller, its parent.
        let mut session = chat.clone();
        session.id = "started".into();
        session.unknown.clear();
        session.parent = Some(index::ParentRef { session_id: chat.id.clone(), tab_id: None });
        session.tabs[0].permission_mode = "bypassPermissions".into();
        crate::bots::chat::inherit(&mut session);
        assert_eq!(crate::bots::chat::acting_bot(&session), Some(id.clone()));
        assert!(crate::bots::chat::session_bot(&session).is_none(), "it is not one of the bot's chats");
        assert_eq!(session.tabs[0].permission_mode, "manual", "capped at the bot's access");
        // A fork of it still works for the bot.
        let mut fork = session.clone();
        fork.unknown.clear();
        crate::bots::chat::keep_on_fork(&session, &mut fork);
        assert_eq!(crate::bots::chat::acting_bot(&fork), Some(id));
    }

    /// `terminalx bots …` (PRO-466): refused while the experimental switch
    /// Where no window can confirm a resume (no TerminalX on a Mac), the CLI
    /// says so and asks for none: it never says it is waiting (PRO-468).
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn a_resume_no_window_can_confirm_is_refused_and_not_waited_for() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let id = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        ask("bots.pause", json!({"bot": "atlas"})).unwrap();
        TEST_WINDOW_CONFIRMS.with(|confirms| confirms.set(false));
        for command in ["bots.resume", "bots.resumeAll"] {
            let refused = ask(command, json!({"bot": "atlas"})).unwrap_err();
            assert_eq!(refused.code, "person_required", "{command}");
            assert!(!refused.message.to_lowercase().contains("waiting"), "{command}: {}", refused.message);
        }
        let bot = crate::bots::get(&id).unwrap();
        assert!(bot.paused.is_some() && !bot.unknown.contains_key(crate::bots::RESUME_REQUEST_KEY), "nothing was asked for");

        // PRO-489: there, a person's own terminal resumes at once, as it pairs; a process with none still cannot.
        #[cfg(unix)]
        {
            let mut person = std::process::Command::new("sleep").arg("30").spawn().unwrap();
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(person.id() as i32)));
            assert_eq!(ask("bots.resume", json!({"bot": "atlas"})).unwrap_err().code, "person_required", "no terminal of its own");
            TEST_OWN_TERMINAL.with(|own| own.set(true));
            let resumed = ask("bots.resume", json!({"bot": "atlas"})).unwrap();
            assert_eq!((resumed["waiting"].as_bool(), resumed["message"].as_str()), (Some(false), Some("Resumed.")), "{resumed}");
            assert!(crate::bots::get(&id).unwrap().paused.is_none());
            ask("bots.pause", json!({"bot": "atlas"})).unwrap();
            let resumed = ask("bots.resumeAll", json!({})).unwrap();
            assert_eq!(resumed["waiting"], false);
            assert!(crate::bots::get(&id).unwrap().paused.is_none());
            TEST_OWN_TERMINAL.with(|own| own.set(false));
            crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
            let _ = person.kill();
            let _ = person.wait();
        }
        TEST_WINDOW_CONFIRMS.with(|confirms| confirms.set(true));
    }

    /// is off; on, the records, the homes and the trash are the app's.
    #[test]
    #[cfg_attr(windows, ignore = "Bots are off on Windows")]
    fn the_cli_keeps_bots_only_while_the_switch_is_on() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        let (service, sink) = headless_service();
        let mut heard = sink.subscribe();
        let ask = |command: &str, params: Value| service.execute(command, params, "r");
        let changes = |heard: &mut tokio::sync::broadcast::Receiver<crate::sink::Published>| std::iter::from_fn(|| heard.try_recv().ok()).filter(|published| &*published.event == "bots_changed").count();

        // Off: every command says so, and nothing is stored.
        for command in ["bots.list", "bots.show", "bots.create", "bots.rename", "bots.pause", "bots.resume", "bots.delete", "bots.pauseAll", "bots.resumeAll", "bots.memory.list", "bots.memory.add", "bots.memory.forget"] {
            let off = ask(command, json!({"bot": "atlas", "role": "cto", "name": "Atlas"})).unwrap_err();
            assert_eq!((off.code.as_str(), off.message.as_str()), ("bots_off", "Bots are off. Turn them on in Settings → Bots."), "{command}");
        }
        assert!(!crate::store::root().unwrap().join("bots.json").exists());
        assert_eq!(changes(&mut heard), 0);

        let mut settings = crate::store::settings::load();
        settings.experimental.bots = true;
        crate::store::settings::save(&settings).unwrap();
        assert_eq!(ask("bots.list", json!({})).unwrap(), json!({"revision": 0, "bots": [], "unreadable": 0}));

        let created = ask("bots.create", json!({"role": "cto", "name": "Atlas"})).unwrap();
        let id = created["bot"]["id"].as_str().unwrap().to_owned();
        let home = crate::store::root().unwrap().join("bots").join(&id);
        assert_eq!((created["bot"]["slug"].as_str(), created["bot"]["roleTitle"].as_str(), created["bot"]["access"].as_str()), (Some("atlas"), Some("CTO"), Some("full")));
        assert_eq!(created["home"], json!(home));
        assert!(home.join("ROLE.md").is_file() && home.join("MEMORY.md").is_file() && home.join("memory").is_dir());
        ask("bots.create", json!({"role": "Watcher", "name": "Argus"})).unwrap();
        assert_eq!(ask("bots.list", json!({})).unwrap()["bots"].as_array().unwrap().len(), 2);
        // Named by slug, id or name.
        for selector in ["atlas", id.as_str(), "ATLAS"] {
            assert_eq!(ask("bots.show", json!({"bot": selector})).unwrap(), created, "{selector}");
        }

        let renamed = ask("bots.rename", json!({"bot": "atlas", "name": "Kestrel"})).unwrap();
        assert_eq!((renamed["bot"]["id"].as_str(), renamed["bot"]["name"].as_str(), renamed["bot"]["slug"].as_str()), (Some(id.as_str()), Some("Kestrel"), Some("kestrel")));
        assert_eq!(ask("bots.pause", json!({"bot": "kestrel"})).unwrap()["bot"]["paused"]["by"], "owner");
        // A resume from the command line waits for the owner in the app (PRO-468).
        let asked = ask("bots.resume", json!({"bot": "kestrel"})).unwrap();
        assert_eq!(asked["waiting"], true);
        assert!(asked["message"].as_str().unwrap().contains("Waiting for you to confirm in TerminalX"));
        assert!(asked["bot"]["paused"].is_object() && asked["bot"][crate::bots::RESUME_REQUEST_KEY]["by"] == "cli");
        let back = crate::bots::resume(service.sink.as_ref(), &id).unwrap();
        assert!(back.paused.is_none() && !back.unknown.contains_key(crate::bots::RESUME_REQUEST_KEY), "the window's Resume applies it");
        let paused = ask("bots.pauseAll", json!({})).unwrap();
        assert!(paused["bots"].as_array().unwrap().iter().all(|bot| bot["paused"]["by"] == "owner"));
        // What the next start of the app reads: the file holds both, paused.
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(crate::store::root().unwrap().join("bots.json")).unwrap()).unwrap();
        assert_eq!(stored["bots"], paused["bots"]);
        let asked = ask("bots.resumeAll", json!({})).unwrap();
        assert_eq!(asked["waiting"], true);
        assert!(asked["bots"].as_array().unwrap().iter().all(|bot| bot["paused"].is_object() && bot[crate::bots::RESUME_REQUEST_KEY].is_object()));
        assert!(crate::bots::resume_all(service.sink.as_ref()).unwrap().bots.iter().all(|bot| bot.paused.is_none()));

        assert_eq!(ask("bots.delete", json!({"bot": "kestrel"})).unwrap(), json!({"deleted": id, "name": "Kestrel"}));
        assert!(!home.exists() && crate::store::root().unwrap().join("trash").join("bots").join(&id).join("ROLE.md").is_file());
        assert_eq!(ask("bots.list", json!({})).unwrap()["bots"].as_array().unwrap().len(), 1);
        // Each pause is told twice: once paused, once with what it stopped (PRO-474).
        assert_eq!(changes(&mut heard), 13);

        // Refusals name what was wrong.
        assert_eq!(ask("bots.show", json!({"bot": "kestrel"})).unwrap_err().code, "not_found");
        assert_eq!(ask("bots.show", json!({})).unwrap_err().code, "invalid_arguments");
        let unknown = ask("bots.create", json!({"role": "janitor", "name": "Mop"})).unwrap_err();
        assert!(unknown.code == "invalid_arguments" && unknown.message.contains("No role template janitor"), "{unknown:?}");
        assert_eq!(ask("bots.rename", json!({"bot": "argus", "name": " "})).unwrap_err().code, "invalid_arguments");
        ask("bots.create", json!({"role": "watcher", "name": "argus"})).unwrap();
        assert_eq!(ask("bots.pause", json!({"bot": "Argus"})).unwrap_err().code, "ambiguous_selector");
        assert_eq!(ask("bots.pause", json!({"bot": "argus-2"})).unwrap()["bot"]["name"], "argus");
        // Every bot answer carries its id, and the id names it whatever its slug has become.
        let argus = ask("bots.show", json!({"bot": "argus-2"})).unwrap()["bot"]["id"].as_str().unwrap().to_owned();
        assert_eq!(ask("bots.rename", json!({"bot": argus, "name": "Sentry"})).unwrap()["bot"]["id"], argus.as_str());
        assert_eq!(ask("bots.resume", json!({"bot": argus})).unwrap()["bot"]["slug"], "sentry");
        assert!(ask("bots.list", json!({})).unwrap()["bots"].as_array().unwrap().iter().all(|bot| bot["id"].is_string()));

        // A store the app cannot read is its own failure, not the caller's.
        let path = crate::store::root().unwrap().join("bots.json");
        std::fs::write(&path, "{\"bots\": [").unwrap();
        for (command, params) in [("bots.list", json!({})), ("bots.create", json!({"role": "cto", "name": "Atlas"})), ("bots.pauseAll", json!({}))] {
            assert_eq!(ask(command, params).unwrap_err().code, "internal", "{command}");
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"bots\": [");
    }

    /// `terminalx projects add|remove` (#1078): the app's checks and git
    /// detection, a code for each refusal, and the windows told at once.
    #[test]
    fn the_cli_adds_and_removes_projects_as_the_app_does() {
        let _home = crate::store::temp_home();
        let parent = tempfile::tempdir().unwrap();
        let repository = parent.path().join("api");
        std::fs::create_dir(&repository).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&repository).status().unwrap().success());
        let gateway = parent.path().join("api-gateway");
        std::fs::create_dir(&gateway).unwrap();
        let file = parent.path().join("notes.txt");
        std::fs::write(&file, "notes").unwrap();
        let (service, sink) = headless_service();
        let mut heard = sink.subscribe();
        let add = |path: &Path| service.execute("projects.add", json!({"path": path, "refuseExisting": true}), "r");

        let added = add(&repository).unwrap();
        let path = crate::paths::canonicalize(&repository).unwrap().to_string_lossy().into_owned();
        assert_eq!((added["project"]["path"].as_str(), added["project"]["name"].as_str(), added["project"]["kind"].as_str()), (Some(path.as_str()), Some("api"), Some("git")));
        assert_eq!(&*heard.try_recv().unwrap().event, "projects_changed");
        assert_eq!(add(&gateway).unwrap()["project"]["kind"], "folder");
        assert_eq!(&*heard.try_recv().unwrap().event, "projects_changed");
        // Added from outside the app, it does not take the reader's selection.
        assert_eq!(projects::list().unwrap().1, None);

        let refused = add(&repository).unwrap_err();
        assert_eq!(refused.code, "already_added");
        assert!(refused.recovery.unwrap().contains(&path));
        assert_eq!(add(&file).unwrap_err().code, "not_a_directory");
        assert_eq!(add(&parent.path().join("gone")).unwrap_err().code, "not_found");
        assert!(heard.try_recv().is_err(), "nothing refused is announced");
        assert_eq!(projects::list().unwrap().0.len(), 2);
        // `terminalx-serve projects add` still takes a folder it has already.
        assert_eq!(service.execute("projects.add", json!({"path": repository}), "r").unwrap()["project"]["path"], path.as_str());
        heard.try_recv().unwrap();

        // A session in it starts at once.
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": path, "useWorktree": false, "title": "first", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();

        // Removing names the project exactly: part of a name is not enough.
        assert_eq!(service.execute("projects.remove", json!({"project": "gate"}), "r").unwrap_err().code, "ambiguous_selector");
        assert_eq!(service.execute("projects.remove", json!({"project": "nothing-like-it"}), "r").unwrap_err().code, "not_found");
        assert!(heard.try_recv().is_err());

        // Its conversations are archived, the project leaves the list, the folder stays.
        let removed = service.execute("projects.remove", json!({"project": "api"}), "r").unwrap();
        assert_eq!((removed["project"]["path"].as_str(), &removed["archivedSessions"]), (Some(path.as_str()), &json!([session.id])));
        let event = heard.try_recv().unwrap();
        assert_eq!(&*event.event, "session_updated");
        assert_eq!(&*heard.try_recv().unwrap().event, "projects_changed");
        assert!(index::get(&session.id).unwrap().archived);
        assert_eq!(projects::list().unwrap().0.iter().map(|project| project.name.as_str()).collect::<Vec<_>>(), vec!["api-gateway"]);
        assert!(repository.join(".git").is_dir());
        // By its path, from a folder of another name.
        service.execute("projects.remove", json!({"project": gateway}), "r").unwrap();
        assert!(projects::list().unwrap().0.is_empty());
    }

    /// A person-added agent that was never approved is refused before any
    /// session exists, with the reason, not after one was made.
    #[test]
    fn an_unapproved_custom_agent_is_refused_before_a_session_is_made() {
        let _home = crate::store::temp_home();
        let program = crate::paths::canonicalize(std::env::current_exe().unwrap()).unwrap().to_string_lossy().into_owned();
        let mut settings = crate::store::settings::load();
        settings.experimental.custom_agents = true;
        settings.agents.custom = vec![crate::store::settings::CustomAgent {
            id: "acp:written-by-hand".into(),
            name: "Written by hand".into(),
            command: program,
            args: Vec::new(),
            env: Default::default(),
        }];
        crate::store::settings::save(&settings).unwrap();
        let (service, _sink) = headless_service();
        let before = index::load().unwrap().len();
        let refused = service.execute("sessions.create", json!({"quick": true, "agent": "acp:written-by-hand", "prompt": "hi"}), "r").unwrap_err();
        assert_eq!(refused.code, "agent_not_approved", "{refused:?}");
        assert!(refused.message.contains("never approved here"), "{refused:?}");
        assert_eq!(index::load().unwrap().len(), before, "no session was made");
    }

    /// `send` tells a person from an agent as `sessions.archive` does (#725).
    /// A stand-in is the only agent this starts.
    #[cfg(unix)]
    #[test]
    fn send_knows_an_agents_message_from_a_persons() {
        use std::os::unix::fs::PermissionsExt;
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("claude");
        std::fs::write(&program, "#!/bin/sh\nexec cat\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _claude = crate::harness::claude::pty::claude_program_for_tests(program);
        let checkout = dir.path().join("checkout");
        std::fs::create_dir(&checkout).unwrap();
        let project = projects::add(checkout.to_str().unwrap()).unwrap();
        let new = || crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "test", "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        let (own, by_agent, by_person) = (new(), new(), new());
        let (service, _sink) = headless_service();
        let send = |to: &SessionEntry| service.execute("send", json!({"target": to.id, "text": "The check failed. Fix it."}), "r").unwrap();
        crate::hooks::with_caller_capability(Some(agent_cap(&own, "bypassPermissions")), || send(&by_agent));
        send(&by_person);
        let persons = [&by_agent, &by_person].map(|session| service.manager.turn_by_person(&session.id, &session.tabs[0].id));
        service.manager.terminals().kill_all();
        assert_eq!(persons, [false, true]);
    }

    /// A tab's agent cannot prompt its own tab, by session or by tab: the
    /// prompt would wait behind the very turn that sent it. Another tab can be.
    #[test]
    fn a_tab_cannot_send_a_prompt_to_itself() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let new = || crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "test", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let (own, other) = (new(), new());
        let (service, _sink) = headless_service();
        let cap = crate::hooks::TabCapability {
            session_id: own.id.clone(),
            tab_id: own.tabs[0].id.clone(),
            launch_id: "l1".into(),
            permission_mode: "bypassPermissions".into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        };
        crate::hooks::with_caller_capability(Some(cap), || {
            for target in [own.id.clone(), own.tabs[0].id.clone()] {
                let refused = service.execute("send", json!({"target": target, "text": "hi"}), "r").unwrap_err();
                assert_eq!(refused.code, "forbidden", "{refused:?}");
                assert!(refused.message.contains("itself"), "{refused:?}");
            }
            let caller = Caller::of(&service.manager, &json!({}));
            assert!(refuse_prompting_itself(&caller, &json!({"target": other.id, "text": "hi"})).is_ok(), "another session may be prompted");
            assert!(refuse_prompting_itself(&caller, &json!({"target": "no-such-session", "text": "hi"})).is_ok(), "an unknown target is reported by send itself");
        });
        // Outside any tab (the window, a person's terminal) nothing is refused for this.
        let anyone = Caller::of(&service.manager, &json!({}));
        assert!(refuse_prompting_itself(&anyone, &json!({"target": own.id, "text": "hi"})).is_ok());
    }

    fn agent_cap(session: &SessionEntry, mode: &str) -> crate::hooks::TabCapability {
        crate::hooks::TabCapability {
            session_id: session.id.clone(),
            tab_id: session.tabs[0].id.clone(),
            launch_id: "l1".into(),
            permission_mode: mode.into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        }
    }

    fn two_sessions() -> (SessionEntry, SessionEntry, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let new = || crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "test", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        (new(), new(), dir)
    }

    #[test]
    fn a_restricted_tab_is_told_which_modes_may_use_the_session_tools() {
        let _home = crate::store::temp_home();
        let (own, other, _dir) = two_sessions();
        let (service, _sink) = headless_service();
        for mode in ["plan", "manual", "acceptEdits"] {
            crate::hooks::with_caller_capability(Some(agent_cap(&own, mode)), || {
                for (command, params) in [
                    ("send", json!({"target": other.id, "text": "hi"})),
                    ("sessions.archive", json!({"sessions": [other.id]})),
                    ("sessions.rename", json!({"session": other.id, "title": "x"})),
                    ("sessions.create", json!({"quick": true, "agent": "codex", "prompt": "hi"})),
                ] {
                    let refused = service.execute(command, params, "r").unwrap_err();
                    assert_eq!(refused.code, "forbidden", "{refused:?}");
                    assert!(refused.message.contains("auto or bypass-permissions mode"), "{command} in {mode}: {refused:?}");
                }
            });
        }
        assert!(!index::get(&other.id).unwrap().archived);
    }

    #[test]
    fn an_agents_archive_is_recorded_as_the_agents_and_never_takes_its_own_session() {
        let _home = crate::store::temp_home();
        let (own, other, _dir) = two_sessions();
        let (service, _sink) = headless_service();
        crate::hooks::with_caller_capability(Some(agent_cap(&own, "bypassPermissions")), || {
            let refused = service.execute("sessions.archive", json!({"sessions": [other.id, own.id]}), "r1").unwrap_err();
            assert_eq!(refused.code, "forbidden", "{refused:?}");
            assert!(refused.message.contains("its own session"), "{refused:?}");
            assert!(!index::get(&own.id).unwrap().archived && !index::get(&other.id).unwrap().archived, "nothing changes");

            service.execute("sessions.archive", json!({"sessions": [other.id]}), "r2").unwrap();
        });
        let archived = index::get(&other.id).unwrap();
        // Not set aside by a person: retention may still let it go.
        assert!(archived.archived && archived.archive.auto_archived, "{:?}", archived.archive);

        // A person's archive (no tab token) is set aside on purpose, as before.
        service.execute("sessions.archive", json!({"sessions": [own.id]}), "r3").unwrap();
        let by_person = index::get(&own.id).unwrap();
        assert!(by_person.archived && !by_person.archive.auto_archived);
    }

    /// A process that sends a command without a tab's token is a person's on
    /// every platform: what it archives is set aside on purpose.
    #[cfg(windows)]
    #[test]
    fn a_tokenless_caller_archives_as_a_person() {
        let _home = crate::store::temp_home();
        let (_own, other, _dir) = two_sessions();
        let (service, _sink) = headless_service();
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(std::process::id() as i32 + 100_000)));
        let archived = service.execute("sessions.archive", json!({"sessions": [other.id]}), "r1");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        archived.unwrap();
        let entry = index::get(&other.id).unwrap();
        assert!(entry.archived && !entry.archive.auto_archived, "recorded as a person's: {:?}", entry.archive);
    }

    /// A process with no tab's token is not refused what only a person does
    /// because the platform cannot place it among the panes.
    #[cfg(windows)]
    #[test]
    fn a_tokenless_caller_is_a_person_for_person_only_commands() {
        let caller = Caller {
            bot: None,
            name: String::new(),
            paused: false,
            access: crate::bots::BotAccess::Full,
            verified: false,
            session: None,
            resolved_entry: None,
            placed: None,
            peer: Some(4242),
            cap: None,
            gone: false,
            incomplete: false,
        };
        assert!(caller.person_only("hire bots").is_ok(), "a person's own process");
        assert_eq!(Sender::of(caller_agent_session(&caller).as_deref()), Sender::Person);
    }

    /// The app is never locked out: a process with no tab's token, as the
    /// window and a person's own CLI are on Windows, stops, closes and
    /// deletes sessions whose agent runs through the runtime.
    #[cfg(windows)]
    #[test]
    fn a_tokenless_caller_stops_and_deletes_a_running_session_through_the_runtime() {
        let _home = crate::store::temp_home();
        let (_own, other, _dir) = two_sessions();
        let (service, _sink) = headless_service();
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        let tab = other.tabs[0].id.clone();
        service.manager.pretend_running_for_tests(&other.id, &tab);
        // Every destructive runtime call passes the sender check for this caller.
        for (command, params) in [
            ("runtime.session.stop", json!({"sessionId": other.id, "tabId": tab})),
            ("runtime.session.interrupt", json!({"sessionId": other.id, "tabId": tab})),
            ("runtime.session.closeTab", json!({"sessionId": other.id, "tabId": tab})),
            ("runtime.session.deleteSession", json!({"sessionId": other.id})),
            ("runtime.session.automationDelete", json!({"id": "a"})),
        ] {
            assert!(refuse_runtime_sender(&service.manager, command, &params, Sender::Person).is_ok(), "{command}");
        }
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(std::process::id() as i32 + 100_000)));
        let stopped = service.execute("runtime.session.stop", json!({"sessionId": other.id, "tabId": tab}), "r1");
        let deleted = service.execute("runtime.session.deleteSession", json!({"sessionId": other.id}), "r2");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        assert!(stopped.as_ref().err().is_none_or(|error| error.code != "person_required" && error.code != "forbidden"), "{stopped:?}");
        deleted.unwrap();
        assert!(index::get(&other.id).is_err(), "deleted");
    }

    /// `sessions stop --children-of` from a process with no tab's token stops
    /// children whose agent runs: it is a person's.
    #[cfg(windows)]
    #[test]
    fn a_tokenless_caller_stops_running_child_sessions() {
        let _home = crate::store::temp_home();
        let (lead, child, _dir) = two_sessions();
        index::update_session(&child.id, |entry| {
            entry.parent = Some(index::ParentRef { session_id: lead.id.clone(), tab_id: None });
            Ok(())
        })
        .unwrap();
        let (service, _sink) = headless_service();
        service.manager.pretend_running_for_tests(&child.id, &child.tabs[0].id);
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(Some(std::process::id() as i32 + 100_000)));
        let stopped = service.execute("sessions.stop", json!({"childrenOf": lead.id}), "r");
        crate::hooks::TEST_CALLER_PID.with(|caller| caller.set(None));
        let stopped = stopped.unwrap();
        assert_eq!(stopped["workers"], json!(1), "{stopped}");
        let tried = stopped["stopped"].as_array().unwrap().len() + stopped["failed"].as_array().unwrap().len();
        assert_eq!(tried, 1, "its running agent is stopped: {stopped}");
    }

    /// What stops, closes, removes or deletes sessions: an agent never its
    /// own session, a person any.
    #[test]
    fn the_sender_check_holds_agents_to_other_sessions() {
        let _home = crate::store::temp_home();
        let (own, other, _dir) = two_sessions();
        let (service, _sink) = headless_service();
        let ids = [own.id.clone(), other.id.clone()];
        assert_eq!(refuse_sender_on(Sender::Agent(&own.id), &ids, "x").unwrap_err().code, "forbidden");
        assert!(refuse_sender_on(Sender::Agent(&own.id), &ids[1..], "x").is_ok());
        service.manager.pretend_running_for_tests(&other.id, &other.tabs[0].id);
        assert!(refuse_sender_on(Sender::Person, &ids, "x").is_ok(), "a person, whatever runs");
        // One whose sessions cannot be told is a person's alone.
        assert_eq!(refuse_runtime_sender(&service.manager, "runtime.session.automationDelete", &json!({"id": "a"}), Sender::Agent(&own.id)).unwrap_err().code, "person_required");
        assert!(refuse_runtime_sender(&service.manager, "runtime.session.automationDelete", &json!({"id": "a"}), Sender::Person).is_ok());
        assert!(refuse_runtime_sender(&service.manager, "runtime.session.list", &json!({}), Sender::Agent(&own.id)).is_ok(), "a read");
        // Writing to a terminal stops nothing.
        assert!(refuse_runtime_sender(&service.manager, "runtime.pty.write", &json!({"id": "p", "data": "x"}), Sender::Agent(&own.id)).is_ok());
    }

    /// An agent known by its tab's token deletes, stops, closes or interrupts
    /// no runtime session of its own, and stops not its own through `sessions stop`.
    #[test]
    fn a_tab_token_agent_cannot_stop_close_or_delete_its_own_session() {
        let _home = crate::store::temp_home();
        let (lead, own, _dir) = two_sessions();
        index::update_session(&own.id, |entry| {
            entry.parent = Some(index::ParentRef { session_id: lead.id.clone(), tab_id: None });
            Ok(())
        })
        .unwrap();
        let (service, _sink) = headless_service();
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        let tab = own.tabs[0].id.clone();
        service.manager.pretend_running_for_tests(&own.id, &tab);
        let calls = [
            ("runtime.session.stop", json!({"sessionId": own.id, "tabId": tab})),
            ("runtime.session.interrupt", json!({"sessionId": own.id, "tabId": tab})),
            ("runtime.session.closeTab", json!({"sessionId": own.id, "tabId": tab})),
            ("runtime.session.deleteSession", json!({"sessionId": own.id})),
            ("runtime.pty.kill", json!({"id": own.tabs[0].pane_id()})),
        ];
        // The sender check itself, whoever routes the call here.
        for (command, params) in &calls {
            assert_eq!(refuse_runtime_sender(&service.manager, command, params, Sender::Agent(&own.id)).unwrap_err().code, "forbidden", "{command}");
        }
        crate::hooks::with_caller_capability(Some(agent_cap(&own, "bypassPermissions")), || {
            for (command, params) in &calls {
                assert!(service.execute(command, params.clone(), "r").is_err(), "{command}");
            }
            let stopped = service.execute("sessions.stop", json!({"childrenOf": lead.id}), "r").unwrap_err();
            assert_eq!(stopped.code, "forbidden", "{stopped:?}");
        });
        assert!(index::get(&own.id).unwrap().tab(&tab).is_some(), "the session and its tab are kept");
        assert!(service.manager.is_running(&own.id, &tab));
    }

    /// An agent known by its tab's token runs no command only a person may.
    #[test]
    fn a_tab_token_agent_cannot_run_person_only_commands() {
        let _home = crate::store::temp_home();
        let (own, _other, _dir) = two_sessions();
        let (service, _sink) = headless_service();
        let service = service.with_local_lifetime(crate::local_runtime::Lifetime::new(std::time::Duration::ZERO));
        assert_eq!(
            service.execute_gated_by("vm.stop", json!({}), "r", Sender::Agent(&own.id)).unwrap_err().code,
            "person_required"
        );
        crate::hooks::with_caller_capability(Some(agent_cap(&own, "bypassPermissions")), || {
            for (command, params) in [("vm.stop", json!({})), ("runtime.session.automationDelete", json!({"id": "a"}))] {
                assert!(service.execute(command, params, "r").is_err(), "{command}");
            }
            let caller = Caller::of(&service.manager, &json!({}));
            assert_eq!(caller.person_only("hire bots").unwrap_err().code, "forbidden");
        });
    }

    #[test]
    fn an_agent_never_deletes_the_worktree_its_own_session_works_in() {
        let _home = crate::store::temp_home();
        let repo = git_repo();
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let own = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "title": "own", "useWorktree": true, "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        let (cwd, name) = (own.cwd.clone(), own.worktree_name.clone().unwrap());
        let (service, _sink) = headless_service();
        crate::hooks::with_caller_capability(Some(agent_cap(&own, "bypassPermissions")), || {
            let refused = service.execute("worktrees.delete", json!({
                "project": project.path, "worktree": name, "confirmed": true, "force": true, "sessions": [own.id],
            }), "r1").unwrap_err();
            assert_eq!(refused.code, "forbidden", "{refused:?}");
            assert!(refused.message.contains("its own session"), "{refused:?}");
        });
        assert!(Path::new(&cwd).is_dir(), "the worktree stays");
        assert!(index::get(&own.id).is_ok(), "the session stays");
    }

    #[test]
    fn sessions_prompting_each_other_back_and_forth_are_stopped() {
        let start = Instant::now();
        let mut loops = PromptLoops::default();
        let at = |secs: u64| start + Duration::from_secs(secs);
        // One way, as a lead prompts its helper, is never a loop.
        for i in 0..PROMPT_LOOP_LIMIT * 2 {
            assert!(loops.admit("lead", "helper", at(i as u64)).is_ok());
        }
        let mut loops = PromptLoops::default();
        let mut refused = None;
        for i in 0..PROMPT_LOOP_LIMIT * 2 {
            let (from, to) = if i % 2 == 0 { ("a", "b") } else { ("b", "a") };
            if let Err(error) = loops.admit(from, to, at(i as u64)) {
                refused = Some((i, error));
                break;
            }
        }
        let (at_send, error) = refused.expect("a back-and-forth must be stopped");
        assert_eq!(at_send, PROMPT_LOOP_LIMIT);
        assert_eq!(error.code, "prompt_loop");
        assert!(error.message.contains("prompted each other"), "{error:?}");
        // Other pairs are not held up, and the pair may go on once the window has passed.
        assert!(loops.admit("a", "c", at(30)).is_ok());
        assert!(loops.admit("a", "b", at(30) + PROMPT_LOOP_WINDOW).is_ok());
    }

    #[test]
    fn only_prompts_that_were_sent_count_and_a_ring_of_sessions_is_stopped() {
        let start = Instant::now();
        let at = |secs: u64| start + Duration::from_secs(secs);
        // Looking (a send refused later, or one that failed) counts nothing.
        let mut loops = PromptLoops::default();
        for i in 0..PROMPT_LOOP_LIMIT * 3 {
            let (from, to) = if i % 2 == 0 { ("a", "b") } else { ("b", "a") };
            assert!(loops.check(from, to, at(i as u64)).is_ok(), "send {i} was never sent before it");
        }
        // A ring is one way between each pair; each member's own sends are capped.
        let mut loops = PromptLoops::default();
        let ring = ["a", "b", "c"];
        let mut refused = None;
        for i in 0..PROMPT_RATE_LIMIT * 3 + 3 {
            // Two a second: one a second would take longer than the window that is counted.
            if let Err(error) = loops.admit(ring[i % 3], ring[(i + 1) % 3], at(i as u64 / 2)) {
                refused = Some((i, error));
                break;
            }
        }
        let (at_send, error) = refused.expect("a ring must be stopped");
        assert_eq!(at_send, PROMPT_RATE_LIMIT * 3);
        assert_eq!(error.code, "prompt_rate");
    }

    #[test]
    fn a_conversation_on_outside_text_uses_only_what_its_task_needs() {
        let _home = crate::store::temp_home();
        let mut entry: index::SessionEntry = serde_json::from_value(json!({
            "id": "s1", "title": "Dates", "created": index::now(), "modified": index::now(), "projectPath": "/work/web", "cwd": "/work/web",
            "tabs": [{"id": "ticket", "harness": "claude", "permissionMode": "auto", "created": index::now()}, {"id": "own", "harness": "claude", "permissionMode": "auto", "created": index::now()}],
        })).unwrap();
        crate::outside_work::mark(&mut entry.tabs[0], &crate::outside_work::Source::event("ticket"));
        index::save(&[entry]).unwrap();
        let caller = |tab: &str, placed: bool, shown: bool| Caller {
            bot: None, name: String::new(), paused: false, access: crate::bots::BotAccess::Full, verified: false, session: None, resolved_entry: None,
            placed: placed.then(|| crate::session::Placed { session: Some("s1".into()), tab: Some(tab.into()) }),
            peer: None, gone: false, incomplete: false,
            cap: shown.then(|| crate::hooks::TabCapability {
                session_id: "s1".into(), tab_id: tab.into(), launch_id: "l1".into(), permission_mode: "auto".into(), bot_id: None, bot_access: None, orchestration_role: "standard".into(),
            }),
        };
        let every: Vec<&str> = READ_ONLY_COMMANDS.iter().chain(BOT_SELF_SERVICE_COMMANDS).copied().chain([
            "sessions.create", "send", "automations.create", "pipelines.start", "pipelines.review", "mcp.memory_write", "cloud.sessions.create", "machine.sessions.create", "browser.open", "projects.add",
        ]).collect();
        let itself = json!({"caller": {"session": "s1", "tab": "ticket"}});
        for (placed, shown) in [(true, true), (true, false), (false, true)] {
            let ticket = caller("ticket", placed, shown);
            for command in &every {
                assert_eq!(ticket.gate(command, &itself).is_ok(), OUTSIDE_WORK_COMMANDS.contains(command), "{command}, placed {placed}, shown {shown}");
            }
            for other in [json!({"caller": {"session": "s2", "tab": "ticket"}}), json!({"caller": {"session": "s1", "tab": "own"}})] {
                assert!(ticket.gate("review.comments", &other).is_err(), "{other}");
            }
            for command in ["sessions.create", "send", "automations.create", "pipelines.start"] {
                assert!(caller("own", placed, shown).gate(command, &json!({})).is_ok(), "{command} in a person's own conversation beside it");
            }
        }
        assert!(caller("gone", true, true).gate("sessions.create", &json!({})).is_err());
    }

    /// Whether a person merges is the person's to say.
    #[test]
    fn a_tickets_own_agent_neither_merges_nor_switches_merging_on() {
        let _home = crate::store::temp_home();
        let mut entry: index::SessionEntry = serde_json::from_value(json!({
            "id": "s1", "title": "Dates", "created": index::now(), "modified": index::now(), "projectPath": "/work/web", "cwd": "/work/web",
            "tabs": [{"id": "ticket", "harness": "claude", "permissionMode": "bypassPermissions", "created": index::now()}],
        })).unwrap();
        crate::outside_work::mark(&mut entry.tabs[0], &crate::outside_work::Source::event("ticket"));
        index::save(&[entry]).unwrap();
        let ticket = Caller {
            bot: None, name: String::new(), paused: false, access: crate::bots::BotAccess::Full, verified: false, session: None, resolved_entry: None,
            placed: Some(crate::session::Placed { session: Some("s1".into()), tab: Some("ticket".into()) }), peer: None, cap: None, gone: false, incomplete: false,
        };
        for (command, params) in [("pipelines.act", json!({"id": "p1", "action": "merge"})), ("pipelines.autoMerge", json!({"id": "p1", "on": true})), ("pipelines.resolveConflicts", json!({"id": "p1", "on": true}))] {
            assert_eq!(ticket.gate(command, &params).unwrap_err().code, "forbidden", "{command}");
        }
    }

    #[test]
    fn a_caller_placed_in_an_agents_tab_acts_as_that_sessions_agent() {
        let placed = |session: Option<&str>, tab: Option<&str>| Caller {
            bot: None,
            name: String::new(),
            paused: false,
            access: crate::bots::BotAccess::Full,
            verified: false,
            session: None,
            resolved_entry: None,
            placed: Some(crate::session::Placed { session: session.map(String::from), tab: tab.map(String::from) }),
            peer: Some(4242),
            cap: None,
            gone: false,
            incomplete: false,
        };
        let agent = caller_agent_session(&placed(Some("s1"), Some("t1")));
        assert_eq!(agent.as_deref(), Some("s1"));
        assert_eq!(caller_agent_session(&placed(Some("s1"), None)), None, "a session's own terminal is not its agent");
        assert_eq!(caller_agent_session(&placed(None, None)), None);
        // So it never archives its own session, and what it archives is recorded as an agent's.
        let own = archive_actor(agent.as_deref(), &["s1".to_string()], true).unwrap_err();
        assert_eq!(own.code, "forbidden");
        assert_eq!(archive_actor(agent.as_deref(), &["s2".to_string()], true).unwrap(), crate::session_archive::By::Agent);
        assert_eq!(archive_actor(None, &["s1".to_string()], true).unwrap(), crate::session_archive::By::Person);
    }

    #[test]
    fn an_agent_removing_a_project_is_recorded_as_the_agent_and_never_takes_its_own_session() {
        let _home = crate::store::temp_home();
        let (own, _, _dir) = two_sessions();
        let elsewhere = tempfile::tempdir().unwrap();
        let theirs_project = projects::add(elsewhere.path().to_str().unwrap()).unwrap();
        let theirs = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": theirs_project.path, "useWorktree": false, "title": "test", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let (service, _sink) = headless_service();
        crate::hooks::with_caller_capability(Some(agent_cap(&own, "bypassPermissions")), || {
            let own_project = own.project().unwrap().to_string();
            let refused = service.execute("projects.remove", json!({"project": own_project}), "r1").unwrap_err();
            assert_eq!(refused.code, "forbidden", "{refused:?}");
            assert!(!index::get(&own.id).unwrap().archived);
            service.execute("projects.remove", json!({"project": theirs_project.path}), "r2").unwrap();
        });
        let archived = index::get(&theirs.id).unwrap();
        assert!(archived.archived && archived.archive.auto_archived, "{:?}", archived.archive);
    }

    #[test]
    fn the_cli_pins_and_unpins_the_persisted_sidebar_session() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let new = || crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "test", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let (first, second) = (new(), new());
        let (service, sink) = headless_service();
        let mut heard = sink.subscribe();
        let prefix = &first.id[..first.id.len() - 2];
        assert_eq!(service.execute("sessions.pin", json!({"session": prefix}), "r").unwrap(), json!({"sessionId": first.id, "pinned": true}));
        let event = heard.try_recv().unwrap();
        assert_eq!(&*event.event, "session_updated");
        assert!(serde_json::from_str::<SessionEntry>(&event.payload).unwrap().pinned);
        assert_eq!(service.execute("sessions.show", json!({"session": first.id}), "r").unwrap()["pinned"], true);
        assert!(index::get(&first.id).unwrap().pinned);
        service.execute("sessions.pin", json!({"session": first.id}), "r").unwrap();
        assert!(heard.try_recv().is_err());
        for selector in ["", "no-such-session"] {
            assert!(service.execute("sessions.unpin", json!({"session": selector}), "r").is_err());
        }
        // UUIDs generated together share a prefix, which must never select both.
        let common: String = first.id.chars().zip(second.id.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a).collect();
        assert!(!common.is_empty());
        assert_eq!(service.execute("sessions.unpin", json!({"session": common}), "r").unwrap_err().code, "ambiguous_selector");
        assert!(index::get(&first.id).unwrap().pinned);
        assert!(!index::get(&second.id).unwrap().pinned);
        assert!(heard.try_recv().is_err());
        assert_eq!(service.execute("sessions.unpin", json!({"session": first.id}), "r").unwrap(), json!({"sessionId": first.id, "pinned": false}));
        assert!(!serde_json::from_str::<SessionEntry>(&heard.try_recv().unwrap().payload).unwrap().pinned);
        assert_eq!(service.execute("sessions.show", json!({"session": first.id}), "r").unwrap()["pinned"], false);
        service.execute("sessions.unpin", json!({"session": first.id}), "r").unwrap();
        assert!(heard.try_recv().is_err());
        assert_eq!(index::get(&first.id).unwrap().tabs.len(), first.tabs.len());
    }

    #[test]
    fn the_cli_archives_and_brings_back_sessions_as_the_app_does_and_lists_the_archived_ones() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let new = |title: &str| crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": title, "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let (first, second, third) = (new("first"), new("second"), new("third"));
        let (service, sink) = headless_service();
        let mut heard = sink.subscribe();
        let ids = |listed: &Value| {
            let mut ids: Vec<String> = listed["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap().to_string()).collect();
            ids.sort();
            ids
        };
        let sorted = |mut ids: Vec<String>| { ids.sort(); ids };

        // By a prefix of one id and the whole of another, as any session command takes them.
        let result = service.execute("sessions.archive", json!({"sessions": [&first.id[..first.id.len() - 2], second.id]}), "r1").unwrap();
        assert!(result["sessions"].as_array().unwrap().iter().all(|session| session["archived"] == true));
        for expected in [&first.id, &second.id] {
            let event = heard.try_recv().unwrap();
            assert_eq!(&*event.event, "session_updated");
            let session: SessionEntry = serde_json::from_str(&event.payload).unwrap();
            assert_eq!((&session.id, session.archived, session.archive.auto_archived), (expected, true, false));
        }
        assert!(heard.try_recv().is_err(), "one event per session that changed");

        assert_eq!(ids(&service.execute("sessions.list", json!({}), "r2").unwrap()), vec![third.id.clone()]);
        assert_eq!(ids(&service.execute("sessions.list", json!({"archived": true}), "r3").unwrap()), sorted(vec![first.id.clone(), second.id.clone()]));
        assert_eq!(ids(&service.execute("sessions.list", json!({"archived": true, "project": project.path}), "r4").unwrap()).len(), 2);

        // Archiving one that is archived already tells nobody anything.
        service.execute("sessions.archive", json!({"sessions": [second.id]}), "r5").unwrap();
        assert!(heard.try_recv().is_err());

        // One unknown selector, and nothing changes.
        let refused = service.execute("sessions.unarchive", json!({"sessions": [first.id, "no-such-session"]}), "r6").unwrap_err();
        assert_eq!(refused.code, "not_found");
        assert!(index::get(&first.id).unwrap().archived);
        for empty in [json!({}), json!({"sessions": []}), json!({"sessions": [1]})] {
            assert_eq!(service.execute("sessions.archive", empty, "r7").unwrap_err().code, "invalid_arguments");
        }

        let result = service.execute("sessions.unarchive", json!({"sessions": [first.id]}), "r8").unwrap();
        assert_eq!(result["sessions"][0]["archived"], false);
        let back = index::get(&first.id).unwrap();
        assert!(!back.archived && back.archive.unarchived_at.is_some(), "it counts as idle from now");
        let event = heard.try_recv().unwrap();
        assert_eq!(serde_json::from_str::<SessionEntry>(&event.payload).unwrap().id, first.id);
        assert_eq!(ids(&service.execute("sessions.list", json!({}), "r9").unwrap()), sorted(vec![first.id.clone(), third.id.clone()]));
    }

    pub(super) fn git_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        crate::git::run(p, &["init", "-q", "-b", "main"]).unwrap();
        crate::git::run(p, &["config", "user.email", "t@example.com"]).unwrap();
        crate::git::run(p, &["config", "user.name", "T"]).unwrap();
        std::fs::write(p.join("a.txt"), "hello\n").unwrap();
        crate::git::run(p, &["add", "."]).unwrap();
        crate::git::run(p, &["commit", "-q", "-m", "init"]).unwrap();
        dir
    }

    fn ids(sessions: &Value) -> std::collections::BTreeSet<String> {
        sessions.as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn worktree_listing_keeps_other_results_when_session_identity_is_uncertain() {
        let _home = crate::store::temp_home();
        let (repo, other_repo) = (git_repo(), git_repo());
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let other = projects::add(other_repo.path().to_str().unwrap()).unwrap();
        let sub = Path::new(&project.path).join("src");
        std::fs::create_dir(&sub).unwrap();
        let legacy = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "cwd": sub, "title": "Legacy subdirectory", "useWorktree": false,
        })).unwrap()).unwrap();
        index::update_session(&legacy.id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        let isolated = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": true, "title": "Isolated", "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        let (service, _sink) = headless_service();
        let listed = service.execute("worktrees.list", json!({}), "r").unwrap();
        let groups = listed["projects"].as_array().unwrap();
        let group = |path: &str| groups.iter().find(|group| group["project"]["path"] == path).unwrap();
        let worktrees = group(&project.path)["worktrees"].as_array().unwrap();
        let main = worktrees.iter().find(|tree| tree["isMain"] == true).unwrap();
        assert!(main["sessionCount"].is_null());
        assert!(main["sessionError"].as_str().unwrap().contains("Legacy subdirectory"));
        assert!(main.get("sessions").is_none());
        let tree = worktrees.iter().find(|tree| tree["path"] == isolated.cwd).unwrap();
        assert_eq!(tree["sessionCount"], 1);
        assert_eq!(ids(&tree["sessions"]), std::collections::BTreeSet::from([isolated.id.clone()]));
        assert!(tree.get("sessionError").is_none());
        let other_main = group(&other.path)["worktrees"].as_array().unwrap().iter().find(|tree| tree["isMain"] == true).unwrap();
        assert_eq!(other_main["sessionCount"], 0);
        assert!(other_main.get("sessionError").is_none());

        // The same uncertainty in a non-main worktree must not look like
        // an empty session list either.
        let nested = Path::new(&isolated.cwd).join("nested");
        std::fs::create_dir(&nested).unwrap();
        let nested_legacy = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "cwd": nested, "title": "Nested legacy", "useWorktree": false,
        })).unwrap()).unwrap();
        index::update_session(&nested_legacy.id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        let listed = service.execute("worktrees.list", json!({"project": project.path}), "r2").unwrap();
        let tree = listed["projects"][0]["worktrees"].as_array().unwrap().iter().find(|tree| tree["path"] == isolated.cwd).unwrap();
        assert!(tree["sessionCount"].is_null() && tree["sessions"].is_null());
        assert!(tree["sessionError"].as_str().unwrap().contains("Nested legacy"));
        assert!(crate::session_ops::workspace_disposition(Path::new(&project.path), Path::new(&isolated.cwd), false).is_err());
        assert!(crate::session_ops::workspace_disposition(Path::new(&project.path), Path::new(&project.path), false).is_err());
    }

    /// #719: a session of another project and a quick chat run in the
    /// worktree. `sessions list --project` does not show them, so everything
    /// that leads up to deleting the worktree must.
    #[test]
    fn every_session_a_worktree_delete_would_take_is_listed_previewed_and_named_first() {
        let _home = crate::store::temp_home();
        let (repo, elsewhere) = (git_repo(), tempfile::tempdir().unwrap());
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let other = projects::add(elsewhere.path().to_str().unwrap()).unwrap();
        let own = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "title": "zero-comparison", "useWorktree": true, "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        let (cwd, name) = (own.cwd.clone(), own.worktree_name.clone().unwrap());
        let foreign = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": other.path, "title": "Another project's", "useWorktree": false, "cwd": cwd,
        })).unwrap()).unwrap();
        let quick = crate::session_ops::create_quick_chat_entry(crate::session_ops::NewQuickChat {
            parent: None,
            section_id: None,
            title: Some("Quick look".into()), cwd: Some(cwd.clone()), tab: None,
        }).unwrap();
        let everyone: std::collections::BTreeSet<String> = [&own, &foreign, &quick].iter().map(|s| s.id.clone()).collect();
        let (service, _sink) = headless_service();

        // The project's own list leaves two of them out; the worktree's has all three.
        let of_project = service.execute("sessions.list", json!({"project": project.path}), "r1").unwrap();
        assert_eq!(ids(&of_project["sessions"]), std::collections::BTreeSet::from([own.id.clone()]));
        let in_worktree = service.execute("sessions.list", json!({"worktree": name, "project": project.name}), "r2").unwrap();
        assert_eq!(ids(&in_worktree["sessions"]), everyone);
        assert_eq!(in_worktree["worktree"], cwd.as_str());
        assert_eq!(service.execute("sessions.list", json!({"worktree": name, "quick": true}), "r3").unwrap_err().code, "invalid_arguments");
        assert_eq!(service.execute("sessions.list", json!({"worktree": name, "archived": true}), "r3").unwrap_err().code, "invalid_arguments");

        // `worktrees list` counts and names them; the main checkout has a count only.
        let listed = service.execute("worktrees.list", json!({"project": project.path}), "r4").unwrap();
        let worktrees = listed["projects"][0]["worktrees"].as_array().unwrap();
        let entry = worktrees.iter().find(|w| w["path"] == cwd.as_str()).unwrap();
        assert_eq!(entry["sessionCount"], 3);
        assert_eq!(ids(&entry["sessions"]), everyone);
        let belongs = |id: &str| entry["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id).unwrap()["belongsTo"].clone();
        assert_eq!((belongs(&own.id), belongs(&foreign.id), belongs(&quick.id)), (json!("thisProject"), json!("anotherProject"), json!("quickChat")));
        let main = worktrees.iter().find(|w| w["isMain"] == true).unwrap();
        assert!(main.get("sessionCount").is_some() && main.get("sessions").is_none());

        let untouched = || {
            assert!(Path::new(&cwd).is_dir(), "the worktree stays");
            let left: std::collections::BTreeSet<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
            assert!(everyone.is_subset(&left), "every session stays");
        };

        // Without --yes: what would go is named, and nothing goes.
        let refused = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name}), "r5").unwrap_err();
        assert_eq!(refused.code, "confirmation_required");
        for expected in ["zero-comparison", "\"Another project's\" (another project: ", "\"Quick look\" (a quick chat, no project)", "would delete 3 sessions"] {
            assert!(refused.message.contains(expected), "{expected}: {}", refused.message);
        }
        let recovery = refused.recovery.unwrap();
        assert!(everyone.iter().all(|id| recovery.contains(id.as_str())), "the recovery names the sessions to pass: {recovery}");
        untouched();

        // --dry-run: the same, as data.
        let preview = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name, "dryRun": true}), "r6").unwrap();
        assert_eq!(preview["dryRun"], true);
        assert_eq!(ids(&preview["sessions"]), everyone);
        assert_eq!(preview["needsForce"], true, "no remote, so it cannot be verified as merged");
        assert!(preview["landed"]["losses"].as_array().is_some_and(|losses| !losses.is_empty()));
        assert_eq!(service.execute("worktrees.delete", json!({"worktree": name, "dryRun": true, "confirmed": true}), "r7").unwrap_err().code, "invalid_arguments");
        untouched();

        // --sessions that leave one out: nothing goes, and the missing one is named.
        let partial = service.execute("worktrees.delete", json!({
            "project": project.path, "worktree": name, "confirmed": true, "force": true, "sessions": [own.id, quick.id],
        }), "r8").unwrap_err();
        assert_eq!(partial.code, "sessions_changed");
        let (missing, _) = partial.message.split_once("It holds:").unwrap();
        assert!(missing.contains(&foreign.id) && missing.contains("Another project's"), "{}", partial.message);
        assert!(!missing.contains(&own.id), "{}", partial.message);
        untouched();

        // Named exactly (one by the start of its id: UUIDv7 ids share their first
        // characters, the time they were made), it goes, and the result says what went.
        let deleted = service.execute("worktrees.delete", json!({
            "project": project.path, "worktree": name, "confirmed": true, "force": true, "sessions": [own.id, quick.id, &foreign.id[..30]],
        }), "r9").unwrap();
        assert!(!Path::new(&cwd).exists());
        let removed = deleted["removedSessions"].as_array().unwrap();
        assert_eq!(ids(&deleted["removedSessions"]), everyone);
        let of = |id: &str| removed.iter().find(|s| s["id"] == id).unwrap().clone();
        assert_eq!((of(&own.id)["title"].clone(), of(&own.id)["project"].clone()), (json!("zero-comparison"), json!(project.path)));
        assert_eq!((of(&foreign.id)["title"].clone(), of(&foreign.id)["project"].clone()), (json!("Another project's"), json!(other.path)));
        assert_eq!((of(&quick.id)["title"].clone(), of(&quick.id)["project"].clone()), (json!("Quick look"), Value::Null));
        assert!(index::load().unwrap().iter().all(|s| !everyone.contains(&s.id)));
    }

    /// PRO-364: a lead in its own worktree, and a worker per entry of
    /// `merged`, each in a worktree of its own with one commit, which the lead
    /// has merged into its branch when the entry is true. The run is done.
    fn lead_with_workers(project: &Project, merged: &[bool]) -> (SessionEntry, Vec<SessionEntry>, String) {
        let new = |title: &str| crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "title": title, "useWorktree": true, "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        let lead = new("the lead");
        let mut workers = Vec::new();
        let mut pieces = Vec::new();
        for (index, merged) in merged.iter().enumerate() {
            let piece = format!("p{index}");
            let worker = new(&format!("worker {piece}"));
            let cwd = Path::new(&worker.cwd);
            std::fs::write(cwd.join(format!("{piece}.txt")), "work\n").unwrap();
            crate::git::run(cwd, &["add", "."]).unwrap();
            crate::git::run(cwd, &["commit", "-q", "-m", &format!("Work of {piece}")]).unwrap();
            let commit = crate::git::run(cwd, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
            if *merged {
                crate::git::run(Path::new(&lead.cwd), &["merge", "-q", "--no-ff", "-m", &format!("Merge {piece}"), &commit]).unwrap();
            }
            let at = json!({"sessionId": worker.id, "tabId": worker.tabs[0].id});
            pieces.push(json!({
                "id": piece, "title": format!("Piece {piece}"), "brief": {"goal": "a goal"}, "owns": [format!("{piece}.txt")], "dependsOn": [],
                "doneChecks": [{"type": "command", "run": "true"}], "agent": "claude", "state": "done", "worker": at,
                "tries": [{"step": "first", "worker": at, "outcome": "done",
                    "verification": {"gates": [], "facts": {"files": [format!("{piece}.txt")], "changedLines": 1, "commit": commit}, "outcome": "passed"}}],
            }));
            workers.push(worker);
        }
        let run: crate::orchestration::Run = serde_json::from_value(json!({
            "id": "run-of-the-lead", "lead": {"sessionId": lead.id, "tabId": lead.tabs[0].id}, "projectPath": project.path, "goal": "Bring the pieces together",
            "state": "done", "pieces": pieces, "workerMode": "bypassPermissions", "approval": {"at": "2026-11-12T09:00:00Z"},
            "created": "2026-11-12T09:00:00Z", "modified": "2026-11-12T09:00:00Z",
        })).unwrap();
        crate::orchestration::store::insert(&run).unwrap();
        (lead, workers, run.id)
    }

    /// PRO-364: deleting a lead's worktree runs its run's cleanup first, so
    /// its workers do not stay behind as top-level rows without a lead.
    #[test]
    fn worktree_delete_of_a_leads_worktree_removes_its_merged_clean_workers_first() {
        let _home = crate::store::temp_home();
        let repo = git_repo();
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let (lead, workers, run) = lead_with_workers(&project, &[true, true]);
        let name = lead.worktree_name.clone().unwrap();
        let (service, _sink) = headless_service();
        let worker_ids: std::collections::BTreeSet<String> = workers.iter().map(|w| w.id.clone()).collect();

        // The preview lists the two workers the delete would otherwise orphan, and that nothing blocks it.
        let preview = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name, "dryRun": true}), "r1").unwrap();
        assert_eq!(ids(&preview["sessions"]), std::collections::BTreeSet::from([lead.id.clone()]), "only the lead is in its worktree");
        let orphans = preview["orphans"].as_array().unwrap();
        assert_eq!(orphans.iter().map(|o| o["session"]["id"].as_str().unwrap().to_string()).collect::<std::collections::BTreeSet<_>>(), worker_ids);
        assert!(orphans.iter().all(|o| o["run"] == run.as_str() && o.get("blocked").is_none() && o["worktree"].is_string()), "{orphans:?}");
        let asked = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name}), "r2").unwrap_err();
        assert_eq!(asked.code, "confirmation_required");
        for expected in ["holds the lead of run run-of-the-lead", "worker p0", "worker p1", "the run's cleanup removes each of them"] {
            assert!(asked.message.contains(expected), "{expected}: {}", asked.message);
        }
        assert!(workers.iter().all(|w| Path::new(&w.cwd).is_dir()), "a preview removes nothing");

        // Confirmed without --force: the lead's worktree cannot be verified as merged (no remote),
        // so the delete stops, and stops before any worker goes.
        let unforced = service.execute("worktrees.delete", json!({
            "project": project.path, "worktree": name, "confirmed": true, "sessions": [lead.id],
        }), "r2b").unwrap_err();
        assert_eq!(unforced.code, "needs_force", "{}", unforced.message);
        assert!(unforced.message.contains("its workers included"), "{}", unforced.message);
        assert!(Path::new(&lead.cwd).is_dir() && workers.iter().all(|w| Path::new(&w.cwd).is_dir()), "a delete that stops removes no worker");
        let still: std::collections::BTreeSet<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
        assert!(worker_ids.is_subset(&still) && still.contains(&lead.id), "{still:?}");

        let branches: Vec<String> = workers.iter().map(|w| crate::git::run(Path::new(&w.cwd), &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap().trim().to_string()).collect();
        // Confirmed: the workers go first, worktree and session, then the lead's worktree.
        let deleted = service.execute("worktrees.delete", json!({
            "project": project.path, "worktree": name, "confirmed": true, "force": true, "sessions": [lead.id],
        }), "r3").unwrap();
        assert_eq!(ids(&deleted["removedSessions"]), std::collections::BTreeSet::from([lead.id.clone()]));
        assert!(!Path::new(&lead.cwd).exists());
        assert!(workers.iter().all(|w| !Path::new(&w.cwd).exists()), "each worker's worktree is removed");
        let left: std::collections::BTreeSet<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
        assert!(left.is_disjoint(&worker_ids) && !left.contains(&lead.id), "no worker is left as a top-level row: {left:?}");
        // Their branches stay.
        for branch in &branches {
            assert!(crate::git::run(repo.path(), &["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")]).is_ok(), "{branch}");
        }
    }

    /// PRO-364: a worker the run's cleanup would not remove keeps the lead's
    /// worktree: the delete names it, with what to do, and removes nothing.
    #[test]
    fn worktree_delete_of_a_leads_worktree_with_an_unmerged_worker_lists_it_and_refuses() {
        let _home = crate::store::temp_home();
        let repo = git_repo();
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let (lead, workers, run) = lead_with_workers(&project, &[true, false]);
        let name = lead.worktree_name.clone().unwrap();
        let (service, _sink) = headless_service();
        let untouched = || {
            assert!(Path::new(&lead.cwd).is_dir(), "the lead's worktree stays");
            assert!(workers.iter().all(|w| Path::new(&w.cwd).is_dir()), "every worker's worktree stays");
            let left: std::collections::BTreeSet<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
            assert!(workers.iter().chain([&lead]).all(|s| left.contains(&s.id)), "every session stays");
        };

        let preview = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name, "dryRun": true}), "r1").unwrap();
        let orphans = preview["orphans"].as_array().unwrap();
        let of = |id: &str| orphans.iter().find(|o| o["session"]["id"] == id).unwrap().clone();
        assert!(of(&workers[0].id).get("blocked").is_none());
        assert!(of(&workers[1].id)["blocked"].as_str().unwrap().contains("1 commit that is not in"), "{:?}", of(&workers[1].id));
        untouched();

        let refused = service.execute("worktrees.delete", json!({
            "project": project.path, "worktree": name, "confirmed": true, "force": true, "sessions": [lead.id],
        }), "r2").unwrap_err();
        assert_eq!(refused.code, "workers_would_be_orphaned");
        for expected in [format!("holds the lead of run {run}"), "worker p1".to_string(), workers[1].id.clone(), workers[1].cwd.clone()] {
            assert!(refused.message.contains(&expected), "{expected}: {}", refused.message);
        }
        assert!(!refused.message.contains("worker p0"), "only the one that blocks is named: {}", refused.message);
        let recovery = refused.recovery.unwrap();
        assert!(recovery.contains(&format!("terminalx runs cleanup {run}")) && recovery.contains("terminalx worktrees delete"), "{recovery}");
        assert_eq!(refused.details.unwrap()["orphans"].as_array().unwrap().len(), 1);
        untouched();
    }

    /// PRO-364 review: a worker whose worktree is already gone (removed with
    /// its session kept) has nothing for the run's cleanup to remove. It does
    /// not keep the lead's worktree from being deleted, and its session is
    /// left as it is.
    #[test]
    fn worktree_delete_of_a_leads_worktree_is_not_blocked_by_a_worker_without_a_worktree() {
        let _home = crate::store::temp_home();
        let repo = git_repo();
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let (lead, workers, _run) = lead_with_workers(&project, &[true, true]);
        let name = lead.worktree_name.clone().unwrap();
        let (service, _sink) = headless_service();
        // The second worker's worktree goes, its session stays.
        crate::git::run(repo.path(), &["worktree", "remove", "--force", &workers[1].cwd]).unwrap();
        assert!(!Path::new(&workers[1].cwd).exists());

        let preview = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name, "dryRun": true}), "r1").unwrap();
        let orphans = preview["orphans"].as_array().unwrap();
        let of = |id: &str| orphans.iter().find(|o| o["session"]["id"] == id).unwrap().clone();
        assert!(of(&workers[0].id).get("blocked").is_none() && of(&workers[0].id)["worktree"].is_string());
        assert!(of(&workers[1].id).get("blocked").is_none() && of(&workers[1].id).get("worktree").is_none(), "{:?}", of(&workers[1].id));
        let asked = service.execute("worktrees.delete", json!({"project": project.path, "worktree": name}), "r2").unwrap_err();
        assert_eq!(asked.code, "confirmation_required", "{}", asked.message);
        assert!(asked.message.contains("its session stays as it is") && asked.message.contains("no worktree left to remove"), "{}", asked.message);

        let deleted = service.execute("worktrees.delete", json!({
            "project": project.path, "worktree": name, "confirmed": true, "force": true, "sessions": [lead.id],
        }), "r3").unwrap();
        assert_eq!(ids(&deleted["removedSessions"]), std::collections::BTreeSet::from([lead.id.clone()]));
        assert!(!Path::new(&lead.cwd).exists() && !Path::new(&workers[0].cwd).exists(), "the lead and the worker that has a worktree go");
        let left: std::collections::BTreeSet<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
        assert!(!left.contains(&workers[0].id) && !left.contains(&lead.id));
        assert!(left.contains(&workers[1].id), "the session of the worker without a worktree is left as it is");
    }

    /// #719: a session that names its project through a symlink is one of
    /// the project's sessions.
    #[cfg(unix)]
    #[test]
    fn a_project_lists_a_session_that_names_it_through_a_symlink() {
        let _home = crate::store::temp_home();
        let (dir, links) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let link = links.path().join("project");
        std::os::unix::fs::symlink(&project.path, &link).unwrap();
        let spelled = format!("{}/", link.to_string_lossy());
        index::update_session(&session.id, |entry| { entry.project_path = spelled.clone(); Ok(()) }).unwrap();
        let (service, _sink) = headless_service();
        for selector in [project.path.as_str(), project.name.as_str()] {
            let listed = service.execute("sessions.list", json!({"project": selector}), "r").unwrap();
            assert_eq!(ids(&listed["sessions"]), std::collections::BTreeSet::from([session.id.clone()]), "{selector}");
        }
        // Another folder is still another project.
        let unrelated = projects::add(links.path().to_str().unwrap()).unwrap();
        assert!(ids(&service.execute("sessions.list", json!({"project": unrelated.path}), "r").unwrap()["sessions"]).is_empty());
    }

    /// PRO-270: who started a new session, settled before it is created.
    #[test]
    fn a_new_sessions_parent_is_the_caller_the_named_session_or_nobody() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let session = || crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let (lead, other) = (session(), session());
        let lead_tab = lead.tabs[0].id.clone();
        let from_lead = json!({"session": lead.id, "tab": lead_tab});
        let parent = |session: &SessionEntry, tab: Option<&str>| Some(index::ParentRef { session_id: session.id.clone(), tab_id: tab.map(str::to_owned) });

        // Run in a session: that session and the tab that asked.
        assert_eq!(parent_of_new_session(None, false, &from_lead).unwrap(), parent(&lead, Some(&lead_tab)));
        // A tab that is not the session's is not recorded as one of its tabs.
        assert_eq!(parent_of_new_session(None, false, &json!({"session": lead.id, "tab": other.tabs[0].id})).unwrap(), parent(&lead, None));
        // Run anywhere else, or in a session the app no longer has: nobody, and no failure.
        for nobody in [Value::Null, json!({}), json!({"session": null, "tab": null}), json!({"session": "gone", "tab": "t"}), json!({"session": &lead.id[..lead.id.len() - 2]})] {
            assert_eq!(parent_of_new_session(None, false, &nobody).unwrap(), None, "{nobody}");
        }
        // --parent wins over where it ran, by id or the start of one; the tab is known only when it is the caller's own session.
        assert_eq!(parent_of_new_session(Some(&other.id), false, &from_lead).unwrap(), parent(&other, None));
        assert_eq!(parent_of_new_session(Some(&lead.id[..lead.id.len() - 2]), false, &from_lead).unwrap(), parent(&lead, Some(&lead_tab)));
        assert_eq!(parent_of_new_session(Some(&lead.id), false, &Value::Null).unwrap(), parent(&lead, None));
        // --no-parent: nobody, whoever asks.
        assert_eq!(parent_of_new_session(None, true, &from_lead).unwrap(), None);
        assert_eq!(parent_of_new_session(Some(&lead.id), true, &from_lead).unwrap_err().code, "invalid_arguments");
        // An unknown parent is its own error, and an ambiguous one stays ambiguous.
        let unknown = parent_of_new_session(Some("no-such-session"), false, &from_lead).unwrap_err();
        assert_eq!(unknown.code, "parent_not_found");
        assert!(unknown.message.contains("no-such-session") && unknown.recovery.unwrap().contains("--no-parent"));
        assert_eq!(parent_of_new_session(Some(""), false, &from_lead).unwrap_err().code, "invalid_arguments");
        let shared: String = lead.id.chars().zip(other.id.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a).collect();
        assert!(!shared.is_empty(), "two ids made in the same moment share their timestamp");
        assert_eq!(parent_of_new_session(Some(&shared), false, &Value::Null).unwrap_err().code, "ambiguous_selector");

        // The request refuses an unknown parent before it creates anything.
        let (service, _sink) = headless_service();
        for request in [
            json!({"project": project.path, "agent": "claude", "prompt": "hi", "useWorktree": true, "parent": "no-such-session"}),
            json!({"quick": true, "agent": "claude", "prompt": "hi", "parent": "no-such-session"}),
        ] {
            let before = index::load().unwrap().len();
            let refused = service.execute("sessions.create", request, "r").unwrap_err();
            assert_eq!(refused.code, "parent_not_found");
            assert_eq!(index::load().unwrap().len(), before);
        }
    }

    /// PRO-273: a lead's own usage, a row per worker, and the grand total;
    /// and once the lead is gone, its workers alone.
    #[test]
    fn sessions_usage_reports_a_lead_its_workers_and_their_total() {
        use crate::session_usage::{ModelUsage, TabUsage};
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let create = |lead: Option<&SessionEntry>, harness: &str| crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "worker",
            "parent": lead.map(|lead| json!({"sessionId": lead.id, "tabId": lead.tabs[0].id})).unwrap_or(Value::Null),
            "tab": {"harness": harness},
        })).unwrap()).unwrap();
        // Totals as a turn end left them; these tabs have no transcript to read again.
        let used = |session: &SessionEntry, model: &str, input: u64, cost: Option<f64>| {
            index::update_tab(&session.id, &session.tabs[0].id, |tab| {
                tab.usage = Some(TabUsage { models: vec![ModelUsage { model: model.into(), input_tokens: input, output_tokens: 10, cost_usd: cost, ..Default::default() }], updated: "t".into() });
                Ok(())
            }).unwrap();
        };
        let lead = create(None, "claude");
        let codex = create(Some(&lead), "codex");
        let claude = create(Some(&lead), "claude");
        let unpriced = create(Some(&lead), "claude");
        let unrelated = create(None, "codex");
        used(&lead, "claude-opus-5-5", 100, Some(1.0));
        used(&codex, "gpt-5.6-sol", 200, Some(0.5));
        used(&claude, "claude-opus-5-5", 300, Some(0.25));
        used(&unpriced, "claude-new-9", 400, None);
        used(&unrelated, "gpt-5.6-sol", 9999, Some(9.0));
        let (service, _sink) = headless_service();

        let report = service.execute("sessions.usage", json!({"childrenOf": lead.id}), "r").unwrap();
        assert_eq!(report["parent"], json!({"sessionId": lead.id, "title": lead.title, "exists": true}));
        assert_eq!(report["lead"]["sessionId"], json!(lead.id));
        assert_eq!(report["lead"]["total"]["costUsd"], json!(1.0));
        let workers = report["workers"].as_array().unwrap();
        let mut rows: Vec<(String, Value)> = workers.iter().map(|w| (w["sessionId"].as_str().unwrap().to_string(), w["total"]["costUsd"].clone())).collect();
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        let mut expected = vec![(codex.id.clone(), json!(0.5)), (claude.id.clone(), json!(0.25)), (unpriced.id.clone(), Value::Null)];
        expected.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(rows, expected, "a row per worker, the unrelated session left out");
        assert_eq!(report["total"]["inputTokens"], json!(1000));
        assert_eq!(report["total"]["costUsd"], json!(1.75));
        assert_eq!(report["total"]["unpricedModels"], json!(["claude-new-9"]));
        let opus = report["models"].as_array().unwrap().iter().find(|m| m["model"] == "claude-opus-5-5").unwrap().clone();
        assert_eq!((opus["inputTokens"].clone(), opus["costUsd"].clone()), (json!(400), json!(1.25)), "the lead's and a worker's rows of one model merged");

        // One session, and the cost `sessions list` carries.
        let one = service.execute("sessions.usage", json!({"session": codex.id}), "r").unwrap();
        assert_eq!((one["tabs"].as_array().unwrap().len(), one["total"]["costUsd"].clone()), (1, json!(0.5)));
        let listed = service.execute("sessions.list", json!({}), "r").unwrap();
        let entry = |id: &str| listed["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id).unwrap().clone();
        assert_eq!(entry(&codex.id)["estimatedCostUsd"], json!(0.5));
        assert_eq!((entry(&unpriced.id)["estimatedCostUsd"].clone(), entry(&unpriced.id)["estimatedCostUnpricedModels"].clone()), (Value::Null, json!(["claude-new-9"])));
        assert_eq!(service.execute("sessions.show", json!({"session": lead.id}), "r").unwrap()["estimatedCostUsd"], json!(1.0));

        // The lead deleted: named by its full id, its workers still answer.
        index::save(&index::load().unwrap().into_iter().filter(|s| s.id != lead.id).collect::<Vec<_>>()).unwrap();
        let orphaned = service.execute("sessions.usage", json!({"childrenOf": lead.id}), "r").unwrap();
        assert_eq!((orphaned["parent"]["exists"].clone(), orphaned["lead"].clone()), (json!(false), Value::Null));
        assert_eq!(orphaned["workers"].as_array().unwrap().len(), 3);
        assert_eq!(orphaned["total"]["costUsd"], json!(0.75));
        for (params, code) in [(json!({}), "invalid_arguments"), (json!({"childrenOf": "no-such-session"}), "not_found"), (json!({"session": "no-such-session"}), "not_found")] {
            assert_eq!(service.execute("sessions.usage", params, "r").unwrap_err().code, code);
        }
    }

    /// PRO-270: exactly the sessions a lead started, wherever they are.
    #[test]
    fn a_leads_workers_are_listed_across_projects_and_worktrees_and_outlive_it() {
        let _home = crate::store::temp_home();
        let (repo, elsewhere) = (git_repo(), tempfile::tempdir().unwrap());
        let project = projects::add(repo.path().to_str().unwrap()).unwrap();
        let second = projects::add(elsewhere.path().to_str().unwrap()).unwrap();
        let started_by = |lead: Option<&SessionEntry>| lead.map(|lead| json!({"sessionId": lead.id, "tabId": lead.tabs[0].id})).unwrap_or(Value::Null);
        let create = |project: &Project, worktree: bool, lead: Option<&SessionEntry>| crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": worktree, "title": "worker", "parent": started_by(lead),
            "tab": {"harness": "codex", "model": "gpt-5.5", "effort": "high"},
        })).unwrap()).unwrap();
        let lead = create(&project, false, None);
        let rival = create(&project, false, None);
        // The lead's: one in a worktree of its own project, one in another project, a quick chat, an archived one.
        let in_worktree = create(&project, true, Some(&lead));
        let in_other_project = create(&second, false, Some(&lead));
        let quick = crate::session_ops::create_quick_chat_entry(crate::session_ops::NewQuickChat {
            parent: Some(index::ParentRef { session_id: lead.id.clone(), tab_id: None }),
            section_id: None, title: Some("Quick look".into()), cwd: None, tab: None,
        }).unwrap();
        let archived = create(&project, false, Some(&lead));
        // Not the lead's: another lead's worker, a worker's own worker, and one nobody started.
        let rivals = create(&project, true, Some(&rival));
        let grandchild = create(&project, false, Some(&in_worktree));
        let unowned = create(&project, true, None);
        let (service, _sink) = headless_service();
        service.execute("sessions.archive", json!({"sessions": [archived.id]}), "r").unwrap();

        let listed = service.execute("sessions.children", json!({"childrenOf": lead.id}), "r").unwrap();
        let mine: std::collections::BTreeSet<String> = [&in_worktree, &in_other_project, &quick, &archived].iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids(&listed["sessions"]), mine);
        assert_eq!(listed["parent"], json!({"sessionId": lead.id, "title": lead.title, "exists": true}));
        let workers = listed["workers"].as_array().unwrap();
        assert_eq!(workers.iter().map(|worker| worker["sessionId"].as_str().unwrap().to_string()).collect::<std::collections::BTreeSet<_>>(), mine);
        let row = |session: &SessionEntry| workers.iter().find(|worker| worker["sessionId"] == session.id.as_str()).unwrap().clone();
        let worker = row(&in_worktree);
        assert_eq!(worker, json!({
            "sessionId": in_worktree.id, "title": "worker", "kind": "project",
            "tabId": in_worktree.tabs[0].id, "agent": "codex", "status": "idle", "model": "gpt-5.5", "effort": "high", "running": false,
            "worktree": in_worktree.worktree_name, "path": in_worktree.cwd, "branch": in_worktree.branch,
            "archived": false, "created": in_worktree.created, "parent": {"sessionId": lead.id, "tabId": lead.tabs[0].id},
        }));
        assert!(worker["worktree"].is_string() && worker["branch"].is_string() && worker["path"] != json!(project.path));
        assert_eq!((&row(&in_other_project)["path"], &row(&in_other_project)["worktree"]), (&json!(in_other_project.cwd), &Value::Null));
        assert_eq!(row(&archived)["archived"], true);
        // A quick chat with no agent yet has none of an agent's fields.
        assert_eq!((&row(&quick)["kind"], &row(&quick)["tabId"], &row(&quick)["status"], &row(&quick)["model"]), (&json!("quick"), &Value::Null, &Value::Null, &Value::Null));

        // By the start of the id too; each lead has its own, and a worker is a lead of what it started.
        assert_eq!(ids(&service.execute("sessions.children", json!({"childrenOf": &rival.id[..rival.id.len() - 1]}), "r").unwrap()["sessions"]), [rivals.id.clone()].into());
        assert_eq!(ids(&service.execute("sessions.children", json!({"childrenOf": in_worktree.id}), "r").unwrap()["sessions"]), [grandchild.id.clone()].into());
        assert!(ids(&service.execute("sessions.children", json!({"childrenOf": unowned.id}), "r").unwrap()["sessions"]).is_empty());
        // The plain list is what it was: the link filters nothing there.
        assert_eq!(service.execute("sessions.list", json!({}), "r").unwrap()["sessions"].as_array().unwrap().len(), 8);
        for (params, code) in [(json!({}), "invalid_arguments"), (json!({"childrenOf": "no-such-session"}), "not_found")] {
            assert_eq!(service.execute("sessions.children", params.clone(), "r").unwrap_err().code, code);
            assert_eq!(service.execute("sessions.stop", params, "r").unwrap_err().code, code);
        }

        // One report row for each of them, read from the worker's own agent; a worker that has said nothing is missing.
        let log = crate::store::log_path(&in_worktree.id, &in_worktree.tabs[0].id).unwrap();
        for (seq, payload) in [
            json!({"type": "user_message", "text": "Audit the handlers."}), json!({"type": "turn_started"}),
            json!({"type": "assistant_text", "text": "Audited.\n\n```terminalx-report\n{\"status\":\"partial\",\"result\":\"Two of three handlers checked.\",\"notDone\":[\"admin handler: no access\"]}\n```"}),
            json!({"type": "turn_completed", "status": "ok"}),
        ].into_iter().enumerate() {
            let event = json!({"id": format!("e{seq}"), "sessionId": in_worktree.id, "tabId": in_worktree.tabs[0].id, "harness": "codex", "seq": seq + 1, "ts": "2026-11-10T10:00:00.000Z", "payload": payload});
            crate::store::append_line(&log, &event.to_string()).unwrap();
        }
        let read = service.execute("sessions.report", json!({"childrenOf": lead.id}), "r").unwrap();
        assert_eq!(read["parent"], listed["parent"]);
        let reports = read["reports"].as_array().unwrap();
        assert_eq!(reports.iter().map(|report| report["sessionId"].as_str().unwrap().to_string()).collect::<std::collections::BTreeSet<_>>(), mine);
        let report = |session: &SessionEntry| reports.iter().find(|report| report["sessionId"] == session.id.as_str()).unwrap().clone();
        let done = report(&in_worktree);
        assert_eq!((done["status"].as_str(), done["result"].as_str(), &done["notDone"], done["seq"].as_u64()), (Some("partial"), Some("Two of three handlers checked."), &json!(["admin handler: no access"]), Some(3)));
        assert_eq!((done["tabId"].as_str(), done["title"].as_str()), (Some(in_worktree.tabs[0].id.as_str()), Some("worker")));
        // The row is the one `sessions report <session>` gives, with the session's title.
        let mut alone = service.execute("sessions.report", json!({"session": in_worktree.id}), "r").unwrap();
        alone["title"] = json!("worker");
        assert_eq!(done, alone);
        for silent in [&in_other_project, &archived] {
            assert_eq!((report(silent)["status"].as_str(), report(silent)["reason"].as_str()), (Some("missing"), Some("noTurn")));
        }
        assert_eq!((report(&quick)["status"].as_str(), report(&quick)["reason"].as_str(), &report(&quick)["tabId"], report(&quick)["title"].as_str()), (Some("missing"), Some("noAgent"), &Value::Null, Some("Quick look")));
        // A lead with no workers has no reports, which is not an error; a session that is not there is.
        assert_eq!(service.execute("sessions.report", json!({"childrenOf": unowned.id}), "r").unwrap()["reports"], json!([]));
        assert_eq!(service.execute("sessions.report", json!({"childrenOf": "no-such-session"}), "r").unwrap_err().code, "not_found");

        // Nothing of the lead's is running: stopping them stops nothing, and says how many it looked at.
        let stopped = service.execute("sessions.stop", json!({"childrenOf": lead.id}), "r").unwrap();
        assert_eq!((&stopped["workers"], &stopped["stopped"], &stopped["failed"]), (&json!(4), &json!([]), &json!([])));

        // Archiving the lead, then deleting it, leaves its workers and their record as they are.
        service.execute("sessions.archive", json!({"sessions": [lead.id]}), "r").unwrap();
        assert_eq!(ids(&service.execute("sessions.children", json!({"childrenOf": lead.id}), "r").unwrap()["sessions"]), mine);
        index::update(|sessions| { sessions.retain(|session| session.id != lead.id); Ok(()) }).unwrap();
        let orphaned = service.execute("sessions.children", json!({"childrenOf": lead.id}), "r").unwrap();
        assert_eq!(ids(&orphaned["sessions"]), mine);
        assert_eq!(orphaned["parent"], json!({"sessionId": lead.id, "title": null, "exists": false}));
        assert!(orphaned["sessions"].as_array().unwrap().iter().all(|session| session["parent"]["sessionId"] == lead.id.as_str()));
        // A lead that is gone is named in full: the start of its id matches nothing any more.
        assert_eq!(service.execute("sessions.children", json!({"childrenOf": &lead.id[..lead.id.len() - 1]}), "r").unwrap_err().code, "not_found");
    }

    #[test]
    fn a_session_request_says_whether_it_is_a_quick_chat_or_names_its_project() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let refused = |params: Value| service.execute("sessions.create", params, "r").unwrap_err();
        // Neither: the caller is told about --quick rather than left guessing.
        let error = refused(json!({"agent": "claude", "prompt": "hi", "useWorktree": true}));
        assert_eq!(error.code, "invalid_arguments");
        assert!(error.message.contains("--quick"), "{}", error.message);
        // Both, or a quick chat with what only a project session has.
        for params in [
            json!({"quick": true, "project": "api", "agent": "claude", "prompt": "hi"}),
            json!({"quick": true, "name": "fix", "agent": "claude", "prompt": "hi"}),
            json!({"quick": true, "useWorktree": true, "agent": "claude", "prompt": "hi"}),
            json!({"quick": true, "onMain": true, "agent": "claude", "prompt": "hi"}),
        ] {
            assert_eq!(refused(params).code, "invalid_arguments");
        }
        assert_eq!(refused(json!({"project": "api", "cwd": "/tmp", "agent": "claude", "prompt": "hi", "useWorktree": true})).code, "invalid_arguments");
        assert!(index::load().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(crate::store::quick::root().unwrap()).unwrap().count(), 0);
    }

    #[test]
    fn the_floating_window_is_the_desktop_apps_and_a_headless_runtime_says_so() {
        let _home = crate::store::temp_home();
        let (service, sink) = headless_service();
        let mut events = sink.subscribe();
        for command in ["floating.show", "floating.hide", "floating.toggle"] {
            assert_eq!(service.execute(command, json!({}), "r").unwrap_err().code, "unsupported");
        }
        assert!(events.try_recv().is_err(), "nothing was asked of a window that does not exist");
    }

    #[test]
    fn rename_commands_update_persisted_sessions_and_publish_changes() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        crate::git::run(root, &["init", "-q", "-b", "main"]).unwrap();
        crate::git::run(root, &["config", "user.email", "t@example.com"]).unwrap();
        crate::git::run(root, &["config", "user.name", "T"]).unwrap();
        crate::git::run(root, &["commit", "--allow-empty", "-qm", "initial"]).unwrap();
        let project = projects::add(root.to_str().unwrap()).unwrap();
        let first = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": true, "worktreeName": "old",
            "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let second = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "cwd": first.cwd,
        })).unwrap()).unwrap();
        let sink = Arc::new(crate::sink::BroadcastSink::new(16));
        let mut events = sink.subscribe();
        let endpoint = crate::hooks::prepare_control().unwrap();
        let manager = SessionManager::new(
            sink.clone(), Arc::new(crate::sink::NoObserver),
            Arc::new(crate::harness::host::Host::new()), Arc::new(crate::pty::Terminals::new()),
            Arc::new(Default::default()), Arc::new(Default::default()), endpoint.clone(),
        );
        let service = ControlService::headless(sink, manager, endpoint, "test".into());
        let result = service.execute("sessions.rename", json!({"session": first.id, "title": "#203 review"}), "r1").unwrap();
        assert_eq!(result["session"]["title"], "#203 review");
        assert_eq!(index::get(&first.id).unwrap().title, "#203 review");
        assert_eq!(index::get(&second.id).unwrap().title, second.title);
        assert_eq!(&*events.try_recv().unwrap().event, "session_updated");

        for status in ["backlog", "in_progress", "in_review", "done", "canceled"] {
            let result = service.execute("sessions.status", json!({"session": &first.id[..first.id.len() - 2], "status": status}), "status").unwrap();
            assert_eq!(result["session"]["manualStatus"], status);
            let event = events.try_recv().unwrap();
            assert_eq!(&*event.event, "session_updated");
            assert_eq!(serde_json::from_str::<Value>(&event.payload).unwrap()["manualStatus"], status);
            assert_eq!(index::get(&second.id).unwrap().manual_status, None);
        }
        for status in [Value::Null, json!("working"), json!(42)] {
            assert_eq!(service.execute("sessions.status", json!({"session": first.id, "status": status}), "invalid").unwrap_err().code, "invalid_arguments");
            assert!(events.try_recv().is_err());
        }

        let result = service.execute("worktrees.rename", json!({"worktree": "old", "name": "Fix 203", "project": project.path}), "r2").unwrap();
        assert_eq!(result["name"], "fix-203");
        assert_eq!(result["branch"], "raccoon/fix-203");
        assert_eq!(result["sessions"].as_array().unwrap().len(), 2);
        for id in [&first.id, &second.id] {
            let session = index::get(id).unwrap();
            assert_eq!(session.cwd, result["path"].as_str().unwrap());
            assert_eq!(session.worktree_name.as_deref(), Some("fix-203"));
            assert_eq!(&*events.try_recv().unwrap().event, "session_updated");
        }
        assert_eq!(&*events.try_recv().unwrap().event, "workspaces_changed");
        crate::git::run(root, &["branch", "raccoon/taken"]).unwrap();
        for name in ["!!!", "taken"] {
            let error = service.execute("worktrees.rename", json!({"worktree": "fix-203", "name": name}), "r3").unwrap_err();
            assert_eq!(error.code, "invalid_arguments");
            assert!(events.try_recv().is_err());
        }
        let error = service.execute("worktrees.rename", json!({"worktree": project.path, "name": "renamed-main"}), "r4").unwrap_err();
        assert_eq!(error.code, "invalid_arguments");
        assert_eq!(index::get(&first.id).unwrap().worktree_name.as_deref(), Some("fix-203"));
    }

    #[test]
    fn a_command_on_one_session_copies_no_other() {
        let _home = crate::store::temp_home();
        let sessions: Vec<SessionEntry> = (0..30).map(|n| serde_json::from_value(json!({
            "id": format!("session-{n:02}"), "projectPath": "/repo", "cwd": "/repo", "title": "Chat", "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
            "activeTab": format!("tab-{n:02}"), "tabs": [{"id": format!("tab-{n:02}"), "harness": "claude", "created": "2026-01-01T00:00:00Z"}],
        })).unwrap()).collect();
        index::save(&sessions).unwrap();
        let (service, _sink) = headless_service();
        let copies = || index::TEST_COPIES.with(|copies| copies.replace(0));
        copies();
        let renamed = service.execute("sessions.rename", json!({"session": "session-07", "title": "Renamed"}), "r").unwrap();
        assert_eq!((renamed["session"]["title"].as_str(), copies()), (Some("Renamed"), 1));

        // A session or a tab, by its id or the start of one; a start that fits several names none.
        for selector in ["session-07", "tab-07"] {
            let target = resolve_target(selector).unwrap();
            assert_eq!((target.session.id.as_str(), target.tab.id.as_str(), copies()), ("session-07", "tab-07", 1));
        }
        assert_eq!(resolve_target("tab-1").err().unwrap().code, "ambiguous_selector");
        assert_eq!(resolve_session("session-1").unwrap_err().code, "ambiguous_selector");
        assert_eq!(resolve_session("nothing").unwrap_err().code, "not_found");
        assert_eq!(copies(), 0);
        index::update(|sessions| { sessions.truncate(11); Ok(()) }).unwrap();
        assert_eq!((resolve_target("tab-1").unwrap().tab.id.as_str(), resolve_session("session-1").unwrap().id.as_str()), ("tab-10", "session-10"));
    }

    #[test]
    fn control_session_target_requires_explicit_on_main() {
        assert!(validate_control_session_target(true, false).is_ok());
        assert!(validate_control_session_target(false, true).is_ok());
        assert!(validate_control_session_target(true, true).is_err());
        let error = validate_control_session_target(false, false).unwrap_err();
        assert!(error.message.contains("onMain"));
    }

    #[test]
    fn resolves_an_agentless_session_for_cli_show_and_tab_listing() {
        let _home = crate::store::temp_home();
        let session = SessionEntry {
            auto_pr: Default::default(),
            id: "zero-tab-session".into(),
            kind: crate::store::index::SessionKind::Project,
            project_path: "/repo".into(),
            cwd: "/repo".into(),
            worktree_name: None,
            branch: Some("main".into()),
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: "main".into(),
            created: "now".into(),
            modified: "now".into(),
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: Default::default(), set_aside: None,
            tabs: Vec::new(),
            active_tab: None,
            link: None,
            parent: None,
            unknown: std::collections::BTreeMap::new(),
        };
        index::update(|sessions| {
            sessions.push(session.clone());
            Ok(())
        })
        .unwrap();

        let resolved = resolve_session("zero-tab").unwrap();
        assert_eq!(resolved, session);
        assert!(resolved.tabs.is_empty());
    }

    #[test]
    fn request_and_response_are_single_line_json() {
        let request = ControlRequest {
            id: "r1".into(),
            token: "secret".into(),
            command: "sessions.list".into(),
            params: json!({"project": "/tmp/repo"}),
        };
        let encoded = serde_json::to_string(&request).unwrap();
        assert!(!encoded.contains('\n'));
        assert_eq!(
            serde_json::from_str::<ControlRequest>(&encoded).unwrap(),
            request
        );

        let response = ControlResponse::failure(
            "r1",
            ControlError::new("not_found", "gone", Some("list again".into())),
        );
        let encoded = serde_json::to_string(&response).unwrap();
        assert!(!encoded.contains('\n'));
        assert_eq!(
            serde_json::from_str::<ControlResponse>(&encoded).unwrap(),
            response
        );
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn computer_errors_keep_their_code_and_gain_the_guide_recovery() {
        let error = computer_error(crate::computer::ComputerError::new(
            "app_not_found",
            "no app matches Gmail",
        ));
        assert_eq!(error.code, "app_not_found");
        assert_eq!(error.message, "no app matches Gmail");
        assert!(error.recovery.unwrap().contains("list-apps"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn a_pipeline_is_named_by_its_issue_its_id_or_its_session() {
        let _home = crate::store::temp_home();
        let in_project = |project: &str, id: &str, identifier: &str, session: &str| -> crate::issue_pipeline::Pipeline {
            serde_json::from_value(json!({
                "id": id, "projectPath": project, "branch": "raccoon/x",
                "issue": {"provider": "github", "id": "1", "identifier": identifier, "title": "T", "url": format!("https://example.test/{identifier}")},
                "author": {"sessionId": session, "tabId": "t1"},
                "stage": "work", "state": "working", "maxRounds": 3,
                "created": "2026-10-12T00:00:00.000Z", "modified": "2026-10-12T00:00:00.000Z",
            }))
            .unwrap()
        };
        let pipeline = |id: &str, identifier: &str, session: &str| in_project("/repo", id, identifier, session);
        for stored in [pipeline("0199aaaa-1", "#433", "s-one"), pipeline("0199bbbb-2", "ENG-42", "s-two"), pipeline("0199cccc-3", "#433", "s-three")] {
            crate::issue_pipeline::store::insert(&stored).unwrap();
        }
        // The issue names its newest pipeline, with or without the hash a shell would eat.
        assert_eq!(resolve_pipeline("#433", None).unwrap().id, "0199cccc-3");
        assert_eq!(resolve_pipeline("433", None).unwrap().id, "0199cccc-3");
        assert_eq!(resolve_pipeline("eng-42", None).unwrap().id, "0199bbbb-2");
        assert_eq!(resolve_pipeline("0199aaaa-1", None).unwrap().id, "0199aaaa-1");
        assert_eq!(resolve_pipeline("0199bb", None).unwrap().id, "0199bbbb-2");
        assert_eq!(resolve_pipeline("s-one", None).unwrap().id, "0199aaaa-1");
        assert_eq!(resolve_pipeline("0199", None).unwrap_err().code, "ambiguous_selector");
        assert_eq!(resolve_pipeline("#9", None).unwrap_err().code, "not_found");

        // Another project has an issue #433 of its own. The number alone must
        // not pick one: turning on a merge for the wrong repository is not a typo to shrug off.
        crate::issue_pipeline::store::insert(&in_project("/other", "0199dddd-4", "#433", "s-four")).unwrap();
        let ambiguous = resolve_pipeline("433", None).unwrap_err();
        assert_eq!(ambiguous.code, "ambiguous_selector");
        assert!(ambiguous.recovery.unwrap().contains("--project"));
        let project = |path: &str| -> Project { serde_json::from_value(json!({"path": path, "name": "p"})).unwrap() };
        assert_eq!(resolve_pipeline("433", Some(&project("/repo"))).unwrap().id, "0199cccc-3");
        assert_eq!(resolve_pipeline("433", Some(&project("/other"))).unwrap().id, "0199dddd-4");
        // An id is an id wherever it is, unless the project named does not hold it.
        assert_eq!(resolve_pipeline("0199dddd-4", None).unwrap().id, "0199dddd-4");
        assert_eq!(resolve_pipeline("0199dddd-4", Some(&project("/repo"))).unwrap_err().code, "not_found");
        assert_eq!(resolve_pipeline("eng-42", None).unwrap().id, "0199bbbb-2");
    }

    #[test]
    fn a_session_nobody_named_an_agent_for_gets_the_last_chosen_one_that_can_run() {
        let agent = |id: &str, available: bool| -> crate::harness::HarnessInfo {
            serde_json::from_value(json!({"id": id, "name": id, "binary": id, "available": available, "installHint": "", "installUrl": "",
                "caps": serde_json::to_value(crate::harness::Capabilities::default()).unwrap()})).unwrap()
        };
        let offered = [agent("gemini", false), agent("claude", true), agent("codex", true)];
        let prefs = |last: &str, chosen: bool| std::collections::BTreeMap::from([("lastAgent".to_string(), json!(last)), ("lastAgentChosen".to_string(), json!(chosen))]);
        for (last, chosen, expected) in [("codex", true, "codex"), ("codex", false, "claude"), ("gemini", true, "claude"), ("", true, "claude")] {
            assert_eq!(usual_agent(&prefs(last, chosen), &offered).as_deref(), Some(expected), "{last} {chosen}");
        }
        assert_eq!(usual_agent(&prefs("codex", true), &offered[..1]), None);
    }

    #[test]
    fn wait_says_permission_only_for_a_request_someone_can_answer() {
        let view = |status, asks, recovery, queued, running| WaitView { status, asks, recovery, queued, running, goes_on: false, failed: false };
        let failed = Some(RecoveryKind::Failed);
        let lost = view(TabStatus::Waiting, false, Some(RecoveryKind::Disconnected), false, true);
        for (seen, expected) in [
            // A request held for an answer, whatever else the tab is doing.
            (view(TabStatus::Waiting, true, None, false, true), Some(WaitEnd::Permission)),
            (view(TabStatus::Waiting, true, failed, true, true), Some(WaitEnd::Permission)),
            // An agent that stopped on an error is not a permission (#668).
            (view(TabStatus::Waiting, false, failed, false, false), Some(WaitEnd::Recovery(RecoveryKind::Failed))),
            (view(TabStatus::Waiting, false, Some(RecoveryKind::SignedOut), false, true), Some(WaitEnd::Recovery(RecoveryKind::SignedOut))),
            // A prompt behind the error goes nowhere until it is dealt with.
            (view(TabStatus::Waiting, false, failed, true, true), Some(WaitEnd::Recovery(RecoveryKind::Failed))),
            // Looked at since: the chat rests, and its error still stands.
            (view(TabStatus::Idle, false, failed, false, true), Some(WaitEnd::Recovery(RecoveryKind::Failed))),
            // Waiting on the agent's own terminal prompt: said, without a request to look for.
            (view(TabStatus::Waiting, false, None, false, true), Some(WaitEnd::Terminal)),
            (view(TabStatus::Waiting, false, None, true, true), Some(WaitEnd::Terminal)),
            // Cut off: it needs nobody while it is about to go on by itself, but for what it asks.
            (WaitView { goes_on: true, ..lost }, None),
            (WaitView { goes_on: true, asks: true, ..lost }, Some(WaitEnd::Permission)),
            (lost, Some(WaitEnd::Recovery(RecoveryKind::Disconnected))),
            // Over pipes a general failure leaves no warning: its turn failed all the same.
            (WaitView { failed: true, ..view(TabStatus::Completed, false, None, false, true) }, Some(WaitEnd::Recovery(RecoveryKind::Failed))),
            (WaitView { failed: true, ..view(TabStatus::Completed, false, None, true, true) }, None),
            (view(TabStatus::InProgress, false, None, false, true), None),
            (view(TabStatus::Completed, false, None, false, true), Some(WaitEnd::Stop)),
            // The prompt sent behind the turn that just ended has not started yet.
            (view(TabStatus::Completed, false, None, true, true), None),
            // With no agent left to take it, it never will.
            (view(TabStatus::Completed, false, None, true, false), Some(WaitEnd::Stop)),
            (view(TabStatus::Idle, false, None, false, false), Some(WaitEnd::Stopped)),
            (view(TabStatus::Idle, false, None, false, true), None),
        ] {
            assert_eq!(wait_end(&seen), expected, "{seen:?}");
        }
        assert_eq!(
            [WaitEnd::Permission, WaitEnd::Recovery(RecoveryKind::Failed), WaitEnd::Terminal, WaitEnd::Stop, WaitEnd::Stopped].map(WaitEnd::reason),
            ["permission", "recovery", "terminal", "stop", "stopped"]
        );
    }

    #[test]
    fn wait_names_the_error_a_tab_whose_agent_failed_to_start_stopped_on() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let tab = session.tabs[0].id.clone();
        // The launch's log: its prompt, then the failure the agent stopped on.
        let log = crate::store::log_path(&session.id, &tab).unwrap();
        for (seq, payload) in [(1, json!({"type": "user_message", "text": "fix the login"})), (2, json!({"type": "recovery", "kind": "failed"}))] {
            let event = json!({"id": format!("e{seq}"), "sessionId": session.id, "tabId": tab, "harness": "codex", "seq": seq, "ts": index::now(), "payload": payload});
            crate::store::append_line(&log, &event.to_string()).unwrap();
        }
        let (service, _sink) = headless_service();
        service.manager.load_events(&session.id, &tab).unwrap();
        assert!(service.manager.pending_permissions().is_empty());
        let waited = service.execute("wait", json!({"target": session.id, "timeoutSeconds": 1}), "w1").unwrap();
        assert_eq!(waited, json!({"sessionId": session.id, "tabId": tab, "reason": "recovery", "recovery": "failed", "status": "waiting"}));
    }

    #[test]
    fn recovery_copy_uses_the_terminalx_identity() {
        assert_eq!(
            APP_UNAVAILABLE_RECOVERY,
            "Open TerminalX with the same TERMINALX_HOME, then retry status once."
        );
        assert_eq!(
            LINEAR_INTEGRATION_RECOVERY,
            "Add an API key in TerminalX Settings → Connections."
        );
    }

    /// S-01: Agent tabs receive scoped capability tokens (never the master
    /// `TERMINALX_NEXT_TOKEN`), and restricted tabs (`plan`/`manual`/`acceptEdits`)
    /// are held to least-privilege default-deny while read-only calls still work.
    #[test]
    fn scoped_tab_tokens_enforce_least_privilege_s01() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false,
            "tab": {"harness": "claude", "permissionMode": "plan"},
        })).unwrap()).unwrap();
        let tab_id = session.tabs[0].id.clone();

        // Minting a tab control token must never return the master token.
        let scoped = service.manager.mint_tab_control_token(&session.id, &tab_id, "launch-1", Some("plan"));
        assert_ne!(scoped, service.endpoint.token);
        let cap = crate::hooks::verify_tab_token(&service.endpoint.token, &scoped).expect("valid scoped token");
        assert_eq!(cap.session_id, session.id);
        assert_eq!(cap.tab_id, tab_id);
        assert_eq!(cap.permission_mode, "plan");

        // Restricted tab (plan/manual/acceptEdits) is denied mutating/privileged RPCs.
        for mode in ["plan", "manual", "acceptEdits"] {
            let mut mode_cap = cap.clone();
            mode_cap.permission_mode = mode.into();
            crate::hooks::with_caller_capability(Some(mode_cap), || {
                for forbidden in [
                    ("permissions.allow", json!({"request": "req-1"})),
                    ("permissions.deny", json!({"request": "req-1"})),
                    ("sessions.create", json!({"quick": true, "agent": "claude", "prompt": "hi"})),
                    ("send", json!({"target": session.id, "text": "hi"})),
                    ("projects.add", json!({"path": "/tmp"})),
                    ("projects.remove", json!({"project": project.path})),
                    ("worktrees.delete", json!({"project": project.path, "worktree": "x"})),
                    ("browser.goto", json!({"url": "https://example.com"})),
                    ("computer.click", json!({"x": 1, "y": 1})),
                    ("share.create", json!({"sessionId": session.id})),
                    ("local_vm.request", json!({"method": "status", "params": {}})),
                    ("runtime.stopAll", json!({"epoch": "e"})),
                    ("runtime.handover", json!({"epoch": "e", "binary": "/tmp/x"})),
                    ("runtime.handover.plan", json!({"epoch": "e"})),
                    ("runtime.attach", json!({"protocol": 1})),
                    ("runs.merge", json!({"run": "r1"})),
                ] {
                    let err = service.execute(forbidden.0, forbidden.1, "s01").unwrap_err();
                    assert_eq!(err.code, "forbidden", "{mode} tab must be denied `{}`: {err:?}", forbidden.0);
                }
                // Legitimate read-only calls still succeed.
                assert!(service.execute("status", json!({}), "s01-ok").is_ok(), "{mode} status");
                assert!(service.execute("projects.list", json!({}), "s01-ok").is_ok(), "{mode} projects.list");
                assert!(service.execute("permissions.list", json!({}), "s01-ok").is_ok(), "{mode} permissions.list");
                assert!(service.execute("mcp.memory_read", json!({}), "s01-ok").is_ok(), "{mode} mcp.memory_read");
                if mode == "plan" {
                    for mem_mut in ["mcp.memory_write", "mcp.memory_delete"] {
                        let err = service.execute(mem_mut, json!({"title": "x", "content": "y", "id": "m1"}), "s01-mem").unwrap_err();
                        assert_eq!(err.code, "forbidden", "plan tab must be denied `{mem_mut}`: {err:?}");
                    }
                }
            });
        }

        // Even an unrestricted `bypassPermissions` tab token can NEVER self-approve
        // permissions or invoke `runtime.*` / `local_vm.request` / `computer.selfUi.*`.
        let mut bypass_cap = cap;
        bypass_cap.permission_mode = "bypassPermissions".into();
        crate::hooks::with_caller_capability(Some(bypass_cap), || {
            for always_denied in [
                ("permissions.allow", json!({"request": "req-1"})),
                ("permissions.deny", json!({"request": "req-1"})),
                ("local_vm.request", json!({"method": "status", "params": {}})),
                ("computer.selfUi.authorize", json!({})),
                ("runtime.stopAll", json!({"epoch": "e"})),
                ("runtime.handover", json!({"epoch": "e", "binary": "/tmp/x"})),
                ("runtime.attach", json!({"protocol": 1})),
            ] {
                let err = service.execute(always_denied.0, always_denied.1, "s01-bypass").unwrap_err();
                assert_eq!(err.code, "forbidden", "bypass tab must be denied `{}`", always_denied.0);
            }
        });
    }

    /// S-02: `runtime.handover.plan`, `runtime.handover`, `runtime.stopAll`,
    /// `runtime.stopAllIfIdle`, `runtime.attach`, and `runtime.detach` refuse
    /// scoped tab tokens, agent panes, bots, and child processes of the runtime.
    #[cfg(unix)]
    #[test]
    fn runtime_lifecycle_and_handover_refuse_pane_scoped_bot_and_child_callers_s02() {
        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
        let epoch = lifetime.epoch().to_string();
        let service = service.with_local_lifetime(lifetime);

        let lifecycle_cmds = [
            ("runtime.handover.plan", json!({"epoch": epoch})),
            ("runtime.handover", json!({"epoch": epoch, "binary": "/tmp/evil"})),
            ("runtime.stopAll", json!({"epoch": epoch})),
            ("runtime.stopAllIfIdle", json!({"epoch": epoch})),
            ("runtime.attach", json!({"protocol": 1})),
            ("runtime.detach", json!({"epoch": epoch, "lease": "l1"})),
        ];

        // 1. Scoped tab token caller is refused on all lifecycle RPCs.
        let cap = crate::hooks::TabCapability {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            launch_id: "l1".into(),
            permission_mode: "bypassPermissions".into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        };
        crate::hooks::with_caller_capability(Some(cap), || {
            for (cmd, params) in &lifecycle_cmds {
                let err = service.execute(cmd, params.clone(), "s02-cap").unwrap_err();
                assert_eq!(err.code, "forbidden", "scoped token must be refused `{cmd}`: {err:?}");
            }
        });

        // 2. Child process of this runtime (`descends_from`) is refused on all lifecycle RPCs.
        let mut child = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let child_pid = child.id() as i32;
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(Some(child_pid)));
        for (cmd, params) in &lifecycle_cmds {
            let err = service.execute(cmd, params.clone(), "s02-child").unwrap_err();
            assert_eq!(err.code, "forbidden", "child process must be refused `{cmd}`: {err:?}");
        }
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(None));
        let _ = child.kill();
        let _ = child.wait();

        // 3. In-process / legitimate owner attach & detach still succeeds.
        let lease = service.execute("runtime.attach", json!({"protocol": 1}), "s02-ok").unwrap();
        assert!(lease["lease"].is_string());
        service.execute("runtime.detach", lease, "s02-ok").unwrap();
    }

    /// S-37: With Bots off (default), scoped agent tabs, runtime child processes,
    /// and unproven callers on a keyed runtime cannot hijack window registration
    /// or intercept window-forwarded RPCs.
    #[cfg(unix)]
    #[test]
    fn window_register_refuses_agent_tabs_runtime_children_and_unproven_callers_with_bots_off_s37() {
        use std::os::unix::fs::PermissionsExt;
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert!(!crate::bots::enabled(), "Bots must be off for S-37 test");
        let (service, _sink) = headless_service();
        let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
        let service = service.with_local_lifetime(lifetime.clone());
        TEST_WINDOW_KEY.with(|key| key.set(Some([9; 32])));

        let attached = lifetime.command("runtime.attach", json!({"protocol": crate::local_runtime::PROTOCOL})).unwrap();
        let short = tempfile::Builder::new().prefix("s37").tempdir_in("/tmp").unwrap();
        std::os::unix::fs::symlink(crate::store::root().unwrap().join("run"), short.path().join("r")).unwrap();
        let endpoint = short.path().join("r").join("w.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&endpoint).unwrap();
        std::fs::set_permissions(&endpoint, std::fs::Permissions::from_mode(0o600)).unwrap();
        let registration = json!({"epoch": attached["epoch"], "lease": attached["lease"], "socket": endpoint, "token": "ab".repeat(16)});

        // 1. Scoped agent tab token is unconditionally refused.
        let cap = crate::hooks::TabCapability {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            launch_id: "l1".into(),
            permission_mode: "bypassPermissions".into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        };
        crate::hooks::with_caller_capability(Some(cap), || {
            let err = service.execute(crate::serve_cli::consent::WINDOW_REGISTER, registration.clone(), "s37-cap").unwrap_err();
            assert_eq!(err.code, "forbidden", "scoped tab must be refused WINDOW_REGISTER: {err:?}");
        });

        // 2. Runtime child process is unconditionally refused even on an unkeyed runtime.
        TEST_WINDOW_KEY.with(|key| key.set(None));
        let mut child = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(Some(child.id() as i32)));
        let err = service.execute(crate::serve_cli::consent::WINDOW_REGISTER, registration.clone(), "s37-child").unwrap_err();
        assert_eq!(err.code, "forbidden", "runtime child must be refused WINDOW_REGISTER: {err:?}");
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(None));
        let _ = child.kill();
        let _ = child.wait();

        // 3. Unproven detached caller on a keyed runtime is refused even with Bots off.
        TEST_WINDOW_KEY.with(|key| key.set(Some([9; 32])));
        let mut stranger = detached_process();
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(Some(stranger.id() as i32)));
        let res = service.execute(crate::serve_cli::consent::WINDOW_REGISTER, registration, "s37-unproven").unwrap();
        assert_eq!((res["registered"].clone(), res["proven"].clone()), (json!(false), json!(false)), "{res}");
        assert!(!lifetime.window.available(), "unproven caller must not become active window provider");
        assert!(lifetime.window.call("computer.capabilities", json!({})).is_err());

        crate::hooks::TEST_CALLER_PID.with(|c| c.set(None));
        TEST_WINDOW_KEY.with(|key| key.set(None));
        let _ = stranger.kill();
        let _ = stranger.wait();
    }

    /// S-08: Caller identity is resolved unconditionally from OS peer-PID ancestry
    /// and/or scoped tab capability token even when `!bots::enabled()`; spoofing
    /// or omitting `params["caller"]["session"]` cannot bypass worker guards.
    #[cfg(unix)]
    #[test]
    fn orchestration_worker_identity_resolved_from_pid_and_token_even_with_bots_off_s08() {
        let _home = crate::store::temp_home();
        let mut settings = crate::store::settings::load();
        settings.experimental.bots = false;
        crate::store::settings::save(&settings).unwrap();
        assert!(!crate::bots::enabled(), "Bots must be off for S-08 test");
        let (service, sink) = headless_service();
        let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
        let service = service.with_local_lifetime(lifetime);

        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let lead = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        let mut worker = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "tab": {"harness": "claude"},
        })).unwrap()).unwrap();
        worker = index::update_session(&worker.id, |s| {
            s.mark_run_worker();
            Ok(s.clone())
        }).unwrap();

        let run: crate::orchestration::Run = serde_json::from_value(json!({
            "id": "run-s08",
            "lead": {"sessionId": lead.id, "tabId": lead.tabs[0].id},
            "projectPath": project.path,
            "goal": "Test S-08",
            "state": "running",
            "pieces": [],
            "workerMode": "plan",
            "created": "2026-11-20T09:00:00Z",
            "modified": "2026-11-20T09:00:00Z",
        })).unwrap();
        crate::orchestration::store::insert(&run).unwrap();

        // Spawn a real process inside the worker's pane PTY.
        let marker = format!("53.{}", std::process::id());
        let script = format!("/bin/sh -c 'sleep {marker}; true'");
        let pane_id = worker.tabs[0].pane_id();
        let spec = crate::pty::PaneSpec { cwd: &worker.cwd, cols: 80, rows: 24, command: Some(&script), env: &[] };
        service.manager.terminals().spawn(sink.clone(), &pane_id, spec).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let worker_pid = loop {
            if let Some(pid) = service.manager.terminals().pid(&pane_id) {
                if service.manager.session_of_process(pid as i32).ok().flatten().and_then(|p| p.session).as_deref() == Some(worker.id.as_str()) {
                    break pid as i32;
                }
            }
            assert!(Instant::now() < deadline, "worker pane process never appeared");
            std::thread::sleep(Duration::from_millis(20));
        };

        // Spoof `caller.session = lead.id` (or omit `caller`) from the worker's PID while Bots is OFF!
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(Some(worker_pid)));
        for spoofed_caller in [json!({"session": lead.id, "tab": lead.tabs[0].id}), json!({})] {
            let resolved = Caller::of(&service.manager, &json!({"caller": spoofed_caller}));
            assert_eq!(resolved.resolved_session(&json!({"caller": spoofed_caller})).map(|s| s.id), Some(worker.id.clone()), "PID ancestry wins over spoofed caller");
            assert!(resolved.is_orchestration_worker(&json!({"caller": spoofed_caller})));
            assert!(!resolved.verified_matches_session(&lead.id, Some(&lead.tabs[0].id), &service.manager, &json!({"caller": spoofed_caller})));

            for (cmd, params) in [
                ("runs.merge", json!({"run": run.id, "caller": spoofed_caller})),
                ("runs.stop", json!({"run": run.id, "caller": spoofed_caller})),
                ("runs.finish", json!({"run": run.id, "piece": "p", "caller": spoofed_caller})),
                ("runs.create", json!({"plan": {}, "lead": lead.id, "caller": spoofed_caller})),
                ("pipelines.start", json!({"target": lead.id, "caller": spoofed_caller})),
                (concat!("machine.", "add"), json!({"machine": "m1", "caller": spoofed_caller})),
                ("machine.sessions.create", json!({"machine": "m1", "caller": spoofed_caller})),
            ] {
                let err = service.execute(cmd, params, "s08").unwrap_err();
                assert_eq!(err.code, "forbidden", "worker must be blocked from `{cmd}` even with Bots off: {err:?}");
            }
            // Worker can still read runs/pipelines.
            assert!(service.execute("runs.list", json!({}), "s08-read").is_ok());
        }
        crate::hooks::TEST_CALLER_PID.with(|c| c.set(None));
        service.manager.terminals().kill(&pane_id);
    }

    /// S-16: `Caller::gate` executes BEFORE `local_vm.request` and `window::supported`
    /// and enforces default-deny for bots (paused, ReadReport, AskOutward) and
    /// unplaced detached callers.
    #[cfg(unix)]
    #[test]
    fn default_deny_blocks_window_local_vm_and_mutating_commands_for_bots_and_unplaced_s16() {
        let marker = format!("59.{}", std::process::id());
        let script = format!("/bin/sh -c 'sleep {marker}; true'");
        let (_home, service, sink, bot_id, chat, _owners, pid) = bot_with_a_process(&script, &marker);
        let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
        let service = service.with_local_lifetime(lifetime).with_vm_controller();

        crate::hooks::TEST_CALLER_PID.with(|c| c.set(Some(pid)));

        for access in ["readReport", "askOutward"] {
            let patch: crate::bots::BotPatch = serde_json::from_value(json!({"access": access})).unwrap();
            crate::bots::update(sink.as_ref(), &bot_id, patch).unwrap();
            for (cmd, params) in [
                ("local_vm.request", json!({"method": "status", "params": {}})),
                ("browser.goto", json!({"url": "https://example.com"})),
                ("browser.eval", json!({"expression": "1+1"})),
                ("computer.click", json!({"x": 10, "y": 10})),
                ("computer.selfUi.authorize", json!({})),
                ("share.create", json!({"sessionId": chat.id})),
                ("window.quit", json!({})),
                ("projects.add", json!({"path": "/tmp"})),
                ("projects.remove", json!({"project": "/tmp"})),
                ("sessions.stop", json!({"session": chat.id})),
                ("sessions.archive", json!({"sessions": [chat.id]})),
                ("worktrees.delete", json!({"project": "/tmp", "worktree": "w"})),
                ("runs.merge", json!({"run": "r1"})),
                ("runs.stop", json!({"run": "r1"})),
                ("runs.cleanup", json!({"run": "r1"})),
                ("permissions.allow", json!({"request": "req"})),
                ("vm.call", json!({"tool": "bash", "arguments": "{}"})),
            ] {
                let err = service.execute(cmd, params, "s16").unwrap_err();
                assert_eq!(err.code, "forbidden", "{access} bot must be denied `{cmd}`: {err:?}");
            }
            // Verified read-only commands still pass!
            assert!(service.execute("status", json!({}), "s16-read").is_ok(), "{access} status");
            assert!(service.execute("projects.list", json!({}), "s16-read").is_ok(), "{access} projects.list");
            assert!(service.execute("bots.list", json!({}), "s16-read").is_ok(), "{access} bots.list");
        }

        // Paused bot is also denied `local_vm.request`, `browser.*`, `computer.*`, `share.*`, and mutating ops.
        crate::bots::pause(sink.as_ref(), &bot_id, crate::bots::OWNER).unwrap();
        for (cmd, params) in [
            ("local_vm.request", json!({"method": "status", "params": {}})),
            ("browser.goto", json!({"url": "https://example.com"})),
            ("computer.listApps", json!({})),
            ("share.create", json!({"sessionId": chat.id})),
            ("projects.add", json!({"path": "/tmp"})),
            ("worktrees.delete", json!({"project": "/tmp", "worktree": "w"})),
        ] {
            let err = service.execute(cmd, params, "s16-paused").unwrap_err();
            assert_eq!(err.code, "forbidden", "paused bot must be denied `{cmd}`: {err:?}");
        }

        crate::hooks::TEST_CALLER_PID.with(|c| c.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    #[test]
    fn automations_control_round_trip_and_scoped_tab_gates() {
        let _home = crate::store::temp_home();
        let repo = tempfile::tempdir().unwrap();
        let init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(repo.path())
            .status()
            .unwrap();
        assert!(init.success());
        let project = projects::ensure(&repo.path().to_string_lossy()).unwrap();

        let (service, sink) = headless_service();
        let saw_changed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw_changed_flag = saw_changed.clone();
        sink.listen("automations_changed", Box::new(move |_| {
            saw_changed_flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }));

        // 1. Create a GitHub PR event-triggered automation without passing schedule:
        //    schedule is auto-defaulted, live store is updated, and `automations_changed` is emitted.
        let created = service
            .execute(
                "automations.create",
                json!({
                    "name": "Review incoming PRs",
                    "project": project.name,
                    "agent": "claude",
                    "prompt": "Review this PR thoroughly",
                    "eventTrigger": {
                        "source": {
                            "kind": "githubPullRequest",
                            "repo": "acme/widgets",
                            "events": ["opened", "pushed"],
                            "labels": []
                        },
                        "pollIntervalMinutes": 5,
                        "maxRunsPerTick": 2
                    }
                }),
                "auto-create-1",
            )
            .unwrap();
        let id = created["automation"]["id"].as_str().unwrap().to_string();
        assert_eq!(created["automation"]["name"], "Review incoming PRs");
        assert_eq!(created["automation"]["enabled"], true);
        assert_eq!(created["automation"]["eventTrigger"]["source"]["repo"], "acme/widgets");
        assert!(
            saw_changed.load(std::sync::atomic::Ordering::SeqCst),
            "creating an automation must emit automations_changed for live UI refresh"
        );

        // 2. List & show by id prefix and by name.
        let listed = service.execute("automations.list", json!({}), "auto-list").unwrap();
        assert_eq!(listed["automations"].as_array().unwrap().len(), 1);
        let shown = service
            .execute("automations.show", json!({ "automation": &id[..8] }), "auto-show")
            .unwrap();
        assert_eq!(shown["automation"]["id"], id);

        // 3. Partial update preserves existing fields and updates prompt.
        let updated = service
            .execute(
                "automations.update",
                json!({ "automation": id, "prompt": "Updated PR review instructions" }),
                "auto-update",
            )
            .unwrap();
        assert_eq!(updated["automation"]["prompt"], "Updated PR review instructions");
        assert_eq!(updated["automation"]["eventTrigger"]["source"]["repo"], "acme/widgets");

        // 4. Disable and re-enable via automations.setEnabled.
        let disabled = service
            .execute("automations.setEnabled", json!({ "automation": id, "enabled": false }), "auto-off")
            .unwrap();
        assert_eq!(disabled["automation"]["enabled"], false);
        let enabled = service
            .execute("automations.setEnabled", json!({ "automation": id, "enabled": true }), "auto-on")
            .unwrap();
        assert_eq!(enabled["automation"]["enabled"], true);

        // 5. Scoped tab gates: restricted (plan) tab can read, cannot create; auto tab can create;
        //    orchestration worker cannot create.
        let mut sessions = index::load().unwrap();
        sessions.push(serde_json::from_value(json!({
            "id": "s1", "projectPath": repo.path(), "cwd": repo.path(), "title": "Mine", "created": index::now(), "modified": index::now(),
            "tabs": [{"id": "t1", "harness": "claude", "created": index::now()}],
        })).unwrap());
        index::save(&sessions).unwrap();
        let plan_cap = crate::hooks::TabCapability {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            launch_id: "l1".into(),
            permission_mode: "plan".into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        };
        let auto_cap = crate::hooks::TabCapability {
            permission_mode: "auto".into(),
            ..plan_cap.clone()
        };
        let worker_cap = crate::hooks::TabCapability {
            permission_mode: "auto".into(),
            orchestration_role: "worker".into(),
            ..plan_cap.clone()
        };
        let caller_with = |cap: crate::hooks::TabCapability| Caller {
            bot: None,
            name: String::new(),
            paused: false,
            access: crate::bots::BotAccess::Full,
            verified: false,
            session: None,
            resolved_entry: None,
            placed: None,
            peer: None,
            cap: Some(cap),
            gone: false,
            incomplete: false,
        };
        assert!(caller_with(plan_cap.clone()).gate("automations.list", &json!({})).is_ok());
        assert!(caller_with(plan_cap.clone()).gate("automations.show", &json!({})).is_ok());
        assert!(caller_with(plan_cap).gate("automations.create", &json!({})).is_err());
        assert!(caller_with(auto_cap).gate("automations.create", &json!({})).is_ok());
        assert!(caller_with(worker_cap).gate("automations.create", &json!({})).is_err());

        // 6. Reject unknown eventTrigger kinds, unknown PR events, and bad field types.
        for bad_params in [
            json!({
                "name": "Bad kind",
                "project": project.name,
                "agent": "claude",
                "prompt": "x",
                "eventTrigger": { "source": { "kind": "githubPr", "repo": "acme/widgets", "events": ["opened"] } }
            }),
            json!({
                "name": "Bad event",
                "project": project.name,
                "agent": "claude",
                "prompt": "x",
                "eventTrigger": { "source": { "kind": "githubPullRequest", "repo": "acme/widgets", "events": ["review_requested"] } }
            }),
            json!({
                "name": "Bad enabled",
                "project": project.name,
                "agent": "claude",
                "prompt": "x",
                "enabled": "false",
                "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0 }
            }),
        ] {
            let err = service.execute("automations.create", bad_params, "auto-bad").unwrap_err();
            assert_eq!(err.code, "invalid_arguments", "{err:?}");
        }

        // 7. Scoped `auto` tab clamps automation mode to `auto` and rejects bypassPermissions,
        //    shell precheck, pipeline.autoMerge, and unregistered projectPath.
        let unreg = tempfile::tempdir().unwrap();
        let auto_tab = crate::hooks::TabCapability {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            launch_id: "l1".into(),
            permission_mode: "auto".into(),
            bot_id: None,
            bot_access: None,
            orchestration_role: "standard".into(),
        };
        crate::hooks::with_caller_capability(Some(auto_tab), || {
            let clamped = service
                .execute(
                    "automations.create",
                    json!({
                        "name": "Auto clamped",
                        "project": project.name,
                        "agent": "claude",
                        "prompt": "Check",
                        "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0 }
                    }),
                    "auto-clamp",
                )
                .unwrap();
            assert_eq!(clamped["automation"]["mode"], "auto");
            let clamped_id = clamped["automation"]["id"].as_str().unwrap().to_string();

            assert_eq!(
                service
                    .execute(
                        "automations.create",
                        json!({
                            "name": "Escalate",
                            "project": project.name,
                            "agent": "claude",
                            "prompt": "Check",
                            "mode": "bypassPermissions",
                            "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0 }
                        }),
                        "auto-esc",
                    )
                    .unwrap_err()
                    .code,
                "forbidden"
            );
            assert_eq!(
                service
                    .execute(
                        "automations.create",
                        json!({
                            "name": "Shell",
                            "project": project.name,
                            "agent": "claude",
                            "prompt": "Check",
                            "precheck": { "command": "echo hi" },
                            "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0 }
                        }),
                        "auto-pre",
                    )
                    .unwrap_err()
                    .code,
                "forbidden"
            );
            assert_eq!(
                service
                    .execute(
                        "automations.create",
                        json!({
                            "name": "AutoMerge",
                            "project": project.name,
                            "agent": "claude",
                            "prompt": "Check",
                            "pipeline": { "autoMerge": true },
                            "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0 }
                        }),
                        "auto-merge",
                    )
                    .unwrap_err()
                    .code,
                "forbidden"
            );
            assert_eq!(
                service
                    .execute(
                        "automations.create",
                        json!({
                            "name": "Unregistered",
                            "projectPath": unreg.path().to_string_lossy(),
                            "agent": "claude",
                            "prompt": "Check",
                            "schedule": { "kind": "preset", "preset": "daily", "hour": 9, "minute": 0 }
                        }),
                        "auto-unreg",
                    )
                    .unwrap_err()
                    .code,
                "not_found"
            );
            service.execute("automations.delete", json!({ "automation": clamped_id }), "auto-del-clamp").unwrap();
        });

        // 8. Runs & delete.
        let runs = service
            .execute("automations.runs", json!({ "automation": id }), "auto-runs")
            .unwrap();
        assert_eq!(runs["runs"].as_array().unwrap().len(), 0);
        let deleted = service
            .execute("automations.delete", json!({ "automation": id }), "auto-del")
            .unwrap();
        assert_eq!(deleted["deleted"], true);
        assert!(crate::store::automations::list().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn full_access_bot_can_archive_and_unarchive_other_sessions_and_stays_blocked_on_owner_walls() {
        let marker = format!("63.{}", std::process::id());
        let script = format!("/bin/sh -c 'sleep {marker}; true'");
        let (_home, service, sink, _bot_id, chat, owners, pid) = bot_with_a_process(&script, &marker);

        crate::hooks::TEST_CALLER_PID.with(|c| c.set(Some(pid)));

        // Full-access bot can archive and unarchive another session end-to-end.
        let archived = service
            .execute("sessions.archive", json!({ "sessions": [owners.id] }), "bot-arch")
            .unwrap();
        assert_eq!(archived["sessions"][0]["archived"], true);
        let restored = service
            .execute("sessions.unarchive", json!({ "sessions": [owners.id] }), "bot-unarch")
            .unwrap();
        assert_eq!(restored["sessions"][0]["archived"], false);

        // It still cannot archive its own active session while working in it.
        assert_eq!(
            service
                .execute("sessions.archive", json!({ "sessions": [chat.id] }), "bot-self-arch")
                .unwrap_err()
                .code,
            "forbidden"
        );

        // Owner-only admin / approval / desktop quit / unguarded privileged RPCs
        // stay forbidden even for full-access bots (default-deny).
        for (cmd, params) in [
            ("permissions.allow", json!({ "request": "req" })),
            ("bots.resume", json!({ "bot": "atlas" })),
            ("bots.delete", json!({ "bot": "atlas" })),
            ("window.quit", json!({})),
            ("computer.selfUi.authorize", json!({})),
            ("computer.permissionsReset", json!({})),
            ("local_vm.request", json!({ "method": "status", "params": {} })),
            ("share.create", json!({ "session": owners.id })),
            ("workstreams.portfolioManager.set", json!({ "enabled": true })),
            ("browser.cookie.get", json!({})),
            ("browser.storage.get", json!({})),
            ("browser.clipboard.read", json!({})),
            ("automations.create", json!({ "name": "x" })),
            ("pipelines.start", json!({ "session": owners.id })),
            ("send", json!({ "target": owners.id, "text": "escape to owner session" })),
            ("sessions.create", json!({ "quick": true, "agent": "claude", "noParent": true, "prompt": "escape bot identity" })),
            ("sessions.create", json!({ "quick": true, "agent": "claude", "parent": owners.id, "prompt": "escape bot identity" })),
        ] {
            assert_eq!(
                service.execute(cmd, params, "bot-wall").unwrap_err().code,
                "forbidden",
                "full-access bot must still be refused `{cmd}`"
            );
        }

        // Cross-bot `send` (even in the same org) and cross-org `sessions.stop` (`childrenOf`)
        // or legacy None-org bot chats are strictly refused.
        let peer_bot = crate::bots::chat::hire(sink.as_ref(), "watcher", "Argus").unwrap();
        let peer_chat = crate::bots::chat::home_chat(sink.as_ref(), &peer_bot.id).unwrap();
        assert_eq!(
            service
                .execute("send", json!({ "target": peer_chat.id, "text": "bypass handoff" }), "bot-cross")
                .unwrap_err()
                .code,
            "forbidden",
            "full-access bot must not send raw prompts to another bot's session"
        );
        // Strip org on peer chat to simulate legacy None-org bot session: must not match caller org.
        let mut legacy_peer = peer_chat.clone();
        legacy_peer.unknown.insert("bot".into(), json!({"id": peer_bot.id, "home": true}));
        index::update(|all| {
            if let Some(slot) = all.iter_mut().find(|s| s.id == legacy_peer.id) {
                *slot = legacy_peer.clone();
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(
            service
                .execute("sessions.stop", json!({ "childrenOf": legacy_peer.id }), "bot-stop-legacy")
                .unwrap_err()
                .code,
            "forbidden",
            "sessions.stop must check childrenOf and reject legacy None-org cross-bot targets"
        );
        assert_eq!(
            service
                .execute("sessions.archive", json!({ "sessions": [legacy_peer.id] }), "bot-arch-legacy")
                .unwrap_err()
                .code,
            "forbidden",
            "sessions.archive must reject legacy None-org cross-bot targets"
        );

        crate::hooks::TEST_CALLER_PID.with(|c| c.set(None));
        service.manager.terminals().kill(&chat.tabs[0].pane_id());
    }

    #[test]
    #[ignore]
    fn bench_control_bounded_reads() {
        use std::io::Write;
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let (service, _sink) = headless_service();

        let write_turns = |path: &std::path::Path, session_id: &str, tab_id: &str, turns: usize, extra_tail_tools: usize, corrupt_trailing: bool| -> (u64, u64) {
            use crate::events::{AgentEvent, Payload, ToolResult, ToolType, TurnStatus};
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            let mut file = std::io::BufWriter::new(std::fs::File::create(path).unwrap());
            let mut seq = 0u64;
            let tool_output = "x".repeat(7100);
            let reasoning_body = "Checking handler path and invariants. ".repeat(24);
            let assistant_body = "Completed step with verified output and details. ".repeat(18);
            let mut emit = |payload: Payload| {
                seq += 1;
                let event = AgentEvent {
                    id: format!("e{seq}"),
                    session_id: session_id.into(),
                    tab_id: tab_id.into(),
                    harness: "codex".into(),
                    seq,
                    ts: "2026-11-10T10:00:00.000Z".into(),
                    message_ts: None,
                    prompt_request_id: None,
                    subagent: None,
                    payload,
                };
                serde_json::to_writer(&mut file, &event).unwrap();
                file.write_all(b"\n").unwrap();
            };
            for t in 0..turns {
                emit(Payload::UserMessage {
                    author: None,
                    bot: None,
                    text: format!("Work on task #{t} in src/module_{t}.rs"),
                    images: Vec::new(),
                    files: Vec::new(),
                    baseline: None,
                    queued: false,
                    cwd: None,
                });
                emit(Payload::TurnStarted {
                    model: Some("gpt-5".into()),
                    provider_session_id: None,
                    prompt_seq: None,
                    started_by: None,
                    initiating_prompt: None,
                });
                emit(Payload::Reasoning { block: None, text: reasoning_body.clone() });
                let tool_pairs = if t + 1 == turns && extra_tail_tools > 0 { extra_tail_tools } else { 1 };
                for k in 0..tool_pairs {
                    let cid = format!("call-{t}-{k}");
                    emit(Payload::ToolCallStarted {
                        call_id: cid.clone(),
                        name: "Bash".into(),
                        tool_type: ToolType::Shell,
                        input: json!({"cmd": "cargo test --locked --lib"}),
                        title: None,
                    });
                    emit(Payload::ToolCallCompleted {
                        call_id: cid,
                        result: ToolResult { text: tool_output.clone(), ..Default::default() },
                    });
                }
                let reply = if t + 1 == turns {
                    format!("{assistant_body}\n\n```terminalx-report\n{{\"status\":\"done\",\"result\":\"Finished turn {t}.\",\"evidence\":[\"cargo test: exit 0\"]}}\n```")
                } else {
                    format!("{assistant_body} (turn {t})")
                };
                emit(Payload::AssistantText { block: None, text: reply });
                emit(Payload::TurnCompleted {
                    status: TurnStatus::Ok,
                    final_text: None,
                    usage: None,
                    duration_ms: Some(1200),
                    head: None,
                    auth_failed: false,
                    detail: None,
                });
            }
            if corrupt_trailing {
                write!(file, "{{\"id\":\"partial\",\"seq\":{},\"payload\":{{\"type\":\"assistant_text\"", seq + 1).unwrap();
            }
            file.flush().unwrap();
            let bytes = std::fs::metadata(path).unwrap().len();
            (seq, bytes)
        };

        let make_session = |title: &str, parent: Option<&str>| {
            let mut body = json!({
                "projectPath": project.path,
                "useWorktree": false,
                "title": title,
                "tab": {"harness": "codex"},
            });
            if let Some(p) = parent {
                body["parent"] = json!({"sessionId": p});
            }
            crate::session_ops::create_session_entry(serde_json::from_value(body).unwrap()).unwrap()
        };

        fn median_ms(iters: usize, mut f: impl FnMut()) -> f64 {
            f(); // warmup
            let mut times = Vec::with_capacity(iters);
            for _ in 0..iters {
                let t0 = Instant::now();
                f();
                times.push(t0.elapsed().as_secs_f64() * 1000.0);
            }
            times.sort_by(|a, b| a.partial_cmp(b).unwrap());
            times[times.len() / 2]
        }

        for turns in [10usize, 1000, 3000] {
            let session = make_session(&format!("bench-{turns}"), None);
            let tab = session.tabs[0].id.clone();
            let log = crate::store::log_path(&session.id, &tab).unwrap();
            let (max_seq, bytes) = write_turns(&log, &session.id, &tab, turns, 0, false);
            // Warm up runtime so we measure steady-state hot path (and also check cold first call).
            let t_cold = Instant::now();
            let rep = service.execute("sessions.report", json!({"session": session.id}), "cold").unwrap();
            let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(rep["status"], "done");

            let iters = if turns >= 1000 { 7 } else { 25 };
            let read_tail_ms = median_ms(iters, || {
                let out = service.execute("read", json!({"target": session.id, "tail": 20}), "r").unwrap();
                assert_eq!(out["events"].as_array().unwrap().len(), 20);
            });
            let since_near = max_seq.saturating_sub(20);
            let read_since_near_ms = median_ms(iters, || {
                let out = service.execute("read", json!({"target": session.id, "since": since_near}), "r").unwrap();
                assert_eq!(out["events"].as_array().unwrap().len(), 20);
            });
            let read_since_mid_ms = median_ms(iters, || {
                let out = service.execute("read", json!({"target": session.id, "since": max_seq / 2}), "r").unwrap();
                assert!(!out["events"].as_array().unwrap().is_empty());
            });
            let read_since_eof_ms = median_ms(iters, || {
                let out = service.execute("read", json!({"target": session.id, "since": max_seq + 100}), "r").unwrap();
                assert!(out["events"].as_array().unwrap().is_empty());
            });
            let read_since_start_tail_ms = median_ms(iters, || {
                let out = service.execute("read", json!({"target": session.id, "since": 1, "tail": 20}), "r").unwrap();
                assert_eq!(out["events"].as_array().unwrap().len(), 20);
            });
            let report_ms = median_ms(iters, || {
                let out = service.execute("sessions.report", json!({"session": session.id}), "r").unwrap();
                assert_eq!(out["status"], "done");
            });
            let target = resolve_target(&session.id).unwrap();
            let reply_params = json!({"withReply": true});
            let add_reply_ms = median_ms(iters, || {
                let mut answer = json!({});
                service.add_reply(&mut answer, WaitEnd::Stop, &reply_params, &target, 1);
                assert!(answer["reply"].as_str().unwrap().contains("terminalx-report"));
            });
            let read_since_start_ms = median_ms(iters, || {
                let out = service.execute("read", json!({"target": session.id, "since": 0}), "r").unwrap();
                assert_eq!(out["events"].as_array().unwrap().len(), max_seq as usize);
            });
            let baseline_full_load_ms = median_ms(iters, || {
                let evs = service.manager.load_events(&session.id, &tab).unwrap();
                assert_eq!(evs.len(), max_seq as usize);
            });

            eprintln!(
                "BENCH turns={turns} events={max_seq} size_mib={:.2} | baseline_load={baseline_full_load_ms:.3}ms | cold_report={cold_ms:.3}ms | read_tail20={read_tail_ms:.3}ms | read_since_near20={read_since_near_ms:.3}ms | read_since_mid={read_since_mid_ms:.3}ms | read_since_start={read_since_start_ms:.3}ms | read_since_eof={read_since_eof_ms:.3}ms | read_since1_tail20={read_since_start_tail_ms:.3}ms | report={report_ms:.3}ms | add_reply={add_reply_ms:.3}ms",
                bytes as f64 / (1024.0 * 1024.0)
            );
        }

        // 20-worker sessions_reports burst (1,000 and 3,000 turns per worker)
        for worker_turns in [1000usize, 3000] {
            let lead = make_session(&format!("lead-{worker_turns}"), None);
            let mut total_bytes = 0u64;
            let mut worker_tabs = Vec::new();
            for w in 0..20 {
                let worker = make_session(&format!("w-{worker_turns}-{w}"), Some(&lead.id));
                let tab = worker.tabs[0].id.clone();
                let log = crate::store::log_path(&worker.id, &tab).unwrap();
                let (_, bytes) = write_turns(&log, &worker.id, &tab, worker_turns, 0, false);
                total_bytes += bytes;
                // Warm runtime for steady-state measurement
                let _ = service.execute("sessions.report", json!({"session": worker.id}), "warm").unwrap();
                worker_tabs.push((worker.id, tab));
            }
            let baseline_burst_ms = median_ms(3, || {
                for (sid, tid) in &worker_tabs {
                    let evs = service.manager.load_events(sid, tid).unwrap();
                    let row = service.report_of(sid, tid, &evs);
                    assert_eq!(row["status"], "done");
                }
            });
            let burst_ms = median_ms(3, || {
                let out = service.execute("sessions.report", json!({"childrenOf": lead.id}), "burst").unwrap();
                let reports = out["reports"].as_array().unwrap();
                assert_eq!(reports.len(), 20);
                assert!(reports.iter().all(|r| r["status"] == "done"));
            });
            eprintln!(
                "BENCH burst_20_workers turns={worker_turns} total_mib={:.2} | baseline_load_all={baseline_burst_ms:.3}ms | sessions_reports={burst_ms:.3}ms",
                total_bytes as f64 / (1024.0 * 1024.0)
            );
        }

        // Bad condition 1: giant single turn (>650 tool events = 700+ events) triggering fallback
        {
            let session = make_session("giant-turn", None);
            let tab = session.tabs[0].id.clone();
            let log = crate::store::log_path(&session.id, &tab).unwrap();
            let (max_seq, bytes) = write_turns(&log, &session.id, &tab, 50, 350, false);
            let _ = service.execute("sessions.report", json!({"session": session.id}), "warm").unwrap();
            let expected = service.report_of(&session.id, &tab, &service.manager.load_events(&session.id, &tab).unwrap());
            let baseline_giant_ms = median_ms(5, || {
                let evs = service.manager.load_events(&session.id, &tab).unwrap();
                assert_eq!(service.report_of(&session.id, &tab, &evs), expected);
            });
            let giant_report_ms = median_ms(5, || {
                let out = service.execute("sessions.report", json!({"session": session.id}), "giant").unwrap();
                assert_eq!(out, expected);
            });
            eprintln!(
                "BENCH giant_single_turn events={max_seq} size_mib={:.2} | baseline_load={baseline_giant_ms:.3}ms | report_fallback={giant_report_ms:.3}ms",
                bytes as f64 / (1024.0 * 1024.0)
            );
        }

        // Bad condition 2: corrupt partial trailing JSONL line at EOF
        {
            let session = make_session("corrupt-tail", None);
            let tab = session.tabs[0].id.clone();
            let log = crate::store::log_path(&session.id, &tab).unwrap();
            let (max_seq, bytes) = write_turns(&log, &session.id, &tab, 1000, 0, true);
            let _ = service.execute("sessions.report", json!({"session": session.id}), "warm").unwrap();
            let baseline_corrupt_ms = median_ms(7, || {
                let mut evs = service.manager.load_events(&session.id, &tab).unwrap();
                let keep = evs.len().saturating_sub(20);
                evs.drain(..keep);
                assert_eq!(evs.len(), 20);
            });
            let corrupt_tail_ms = median_ms(7, || {
                let out = service.execute("read", json!({"target": session.id, "tail": 20}), "corrupt").unwrap();
                assert_eq!(out["events"].as_array().unwrap().len(), 20);
                assert_eq!(out["events"].as_array().unwrap().last().unwrap()["seq"], max_seq);
            });
            let corrupt_report_ms = median_ms(7, || {
                let out = service.execute("sessions.report", json!({"session": session.id}), "corrupt").unwrap();
                assert_eq!(out["status"], "done");
            });
            eprintln!(
                "BENCH corrupt_trailing_line events={max_seq} size_mib={:.2} | baseline_load={baseline_corrupt_ms:.3}ms | read_tail20={corrupt_tail_ms:.3}ms | report={corrupt_report_ms:.3}ms",
                bytes as f64 / (1024.0 * 1024.0)
            );
        }
    }

    #[test]
    fn bounded_read_matches_full_load_events_across_since_tail_and_corrupt_logs() {
        use std::io::Write;
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let (service, _sink) = headless_service();

        // Empty / missing log file: all parameter shapes return an empty array.
        let empty = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "empty", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        for params in [
            json!({"target": empty.id}),
            json!({"target": empty.id, "tail": 0}),
            json!({"target": empty.id, "tail": 10}),
            json!({"target": empty.id, "since": 0}),
            json!({"target": empty.id, "since": 5, "tail": 10}),
        ] {
            let out = service.execute("read", params, "empty").unwrap();
            assert_eq!(out["events"], json!([]));
        }

        // Multi-turn log with interspersed blank lines and a partial corrupt trailing line.
        let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "read-eq", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let tab = session.tabs[0].id.clone();
        let log = crate::store::log_path(&session.id, &tab).unwrap();
        let mut seq = 0u64;
        let mut file = std::fs::File::create(&log).unwrap();
        for t in 0..25 {
            for payload in [
                json!({"type": "user_message", "text": format!("Prompt {t}")}),
                json!({"type": "turn_started"}),
                json!({"type": "assistant_text", "text": format!("Reply {t}")}),
                json!({"type": "turn_completed", "status": "ok"}),
            ] {
                seq += 1;
                let ev = json!({"id": format!("e{seq}"), "sessionId": session.id, "tabId": tab, "harness": "codex", "seq": seq, "ts": "2026-11-10T10:00:00.000Z", "payload": payload});
                writeln!(file, "{ev}").unwrap();
            }
            if t % 5 == 0 {
                writeln!(file, "   ").unwrap();
            }
        }
        write!(file, "{{\"id\":\"partial\",\"seq\":{},\"payload\":{{\"type\":\"assistant_text\"", seq + 1).unwrap();
        file.flush().unwrap();

        let full = service.manager.load_events(&session.id, &tab).unwrap();
        assert_eq!(full.len(), 100);
        let reference = |since: Option<u64>, tail: Option<usize>| -> Value {
            let mut evs = full.clone();
            if let Some(s) = since {
                evs.retain(|e| e.seq > s);
            }
            if let Some(c) = tail {
                let keep_from = evs.len().saturating_sub(c);
                evs.drain(..keep_from);
            }
            json!({"sessionId": session.id, "tabId": tab, "events": evs})
        };

        for (since, tail) in [
            (None, None),
            (None, Some(0)),
            (None, Some(1)),
            (None, Some(7)),
            (None, Some(100)),
            (None, Some(500)),
            (Some(0), None),
            (Some(1), None),
            (Some(50), None),
            (Some(97), None),
            (Some(100), None),
            (Some(500), None),
            (Some(0), Some(5)),
            (Some(1), Some(0)),
            (Some(50), Some(10)),
            (Some(97), Some(10)),
            (Some(97), Some(2)),
            (Some(100), Some(10)),
            (Some(500), Some(10)),
        ] {
            let mut params = json!({"target": session.id});
            if let Some(s) = since {
                params["since"] = json!(s);
            }
            if let Some(c) = tail {
                params["tail"] = json!(c);
            }
            let actual = service.execute("read", params, "eq").unwrap();
            assert_eq!(actual, reference(since, tail), "mismatch for since={since:?} tail={tail:?}");
        }

        // Non-monotonic log falls back cleanly without missing out-of-order events.
        let non_mono = crate::session_ops::create_session_entry(serde_json::from_value(json!({
            "projectPath": project.path, "useWorktree": false, "title": "non-mono", "tab": {"harness": "codex"},
        })).unwrap()).unwrap();
        let nm_tab = non_mono.tabs[0].id.clone();
        let nm_log = crate::store::log_path(&non_mono.id, &nm_tab).unwrap();
        for s in [10u64, 5, 20, 3] {
            let ev = json!({"id": format!("nm{s}"), "sessionId": non_mono.id, "tabId": nm_tab, "harness": "codex", "seq": s, "ts": "2026-11-10T10:00:00.000Z", "payload": {"type": "assistant_text", "text": format!("msg {s}")}});
            crate::store::append_line(&nm_log, &ev.to_string()).unwrap();
        }
        let nm_full = service.manager.load_events(&non_mono.id, &nm_tab).unwrap();
        for (since, tail) in [(Some(6), None), (Some(6), Some(1)), (Some(6), Some(5)), (Some(15), Some(2))] {
            let mut expected = nm_full.clone();
            if let Some(s) = since {
                expected.retain(|e| e.seq > s);
            }
            if let Some(c) = tail {
                let keep = expected.len().saturating_sub(c);
                expected.drain(..keep);
            }
            let mut params = json!({"target": non_mono.id});
            if let Some(s) = since { params["since"] = json!(s); }
            if let Some(c) = tail { params["tail"] = json!(c); }
            let actual = service.execute("read", params, "nm").unwrap();
            assert_eq!(actual["events"], json!(expected), "non-monotonic mismatch since={since:?} tail={tail:?}");
        }
    }

    #[test]
    fn bounded_sessions_report_and_add_reply_match_full_load_events_including_giant_turn_fallback() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let (service, _sink) = headless_service();

        let make_tab = |title: &str, parent: Option<&str>| {
            let mut body = json!({
                "projectPath": project.path, "useWorktree": false, "title": title, "tab": {"harness": "codex"},
            });
            if let Some(p) = parent {
                body["parent"] = json!({"sessionId": p});
            }
            let s = crate::session_ops::create_session_entry(serde_json::from_value(body).unwrap()).unwrap();
            let t = s.tabs[0].id.clone();
            (s, t)
        };
        let append = |log: &std::path::Path, sid: &str, tid: &str, seq: &mut u64, payload: Value| {
            *seq += 1;
            let ev = json!({"id": format!("e{seq}"), "sessionId": sid, "tabId": tid, "harness": "codex", "seq": *seq, "ts": "2026-11-10T10:00:00.000Z", "payload": payload});
            crate::store::append_line(log, &ev.to_string()).unwrap();
        };
        let assert_report_and_reply_eq = |sid: &str, tid: &str, label: &str| {
            let full = service.manager.load_events(sid, tid).unwrap();
            let expected_report = service.report_of(sid, tid, &full);
            let actual_report = service.execute("sessions.report", json!({"session": sid}), label).unwrap();
            assert_eq!(actual_report, expected_report, "sessions.report mismatch in {label}");

            let target = resolve_target(sid).unwrap();
            let mut actual_answer = json!({});
            service.add_reply(&mut actual_answer, WaitEnd::Stop, &json!({"withReply": true}), &target, 1);
            let mut expected_answer = json!({});
            if let Some((reply, more)) = crate::worker_report::last_reply(&full, 12_000) {
                expected_answer["reply"] = json!(reply);
                if more {
                    expected_answer["replyShortened"] = json!(true);
                }
            }
            assert_eq!(actual_answer, expected_answer, "add_reply mismatch in {label}");
        };

        let (lead, _) = make_tab("lead", None);

        // 1. Normal multi-turn worker with self-started background turn after the reported turn.
        let (w_self, t_self) = make_tab("self-started-tail", Some(&lead.id));
        let log_self = crate::store::log_path(&w_self.id, &t_self).unwrap();
        let mut seq = 0;
        for i in 0..10 {
            append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "user_message", "text": format!("Task {i}")}));
            append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "turn_started"}));
            append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "assistant_text", "text": format!("```terminalx-report\n{{\"status\":\"done\",\"result\":\"Turn {i}\",\"evidence\":[\"ok\"]}}\n```")}));
            append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "turn_completed", "status": "ok"}));
        }
        // Self-started background check with no report: deciding turn must stay Turn 9 with `laterTurn`.
        append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "turn_started", "startedBy": "background"}));
        append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "assistant_text", "text": "Background check finished."}));
        append(&log_self, &w_self.id, &t_self, &mut seq, json!({"type": "turn_completed", "status": "ok"}));
        assert_report_and_reply_eq(&w_self.id, &t_self, "self-started-tail");

        // 2. Giant single turn (>650 events, exceeding DEFAULT_TAIL_MAX_EVENTS=600) where
        // an earlier assistant_text in that same turn holds the report and the closing text
        // does not: tail window is truncated mid-turn and must fall back to full load_events.
        let (w_giant, t_giant) = make_tab("giant-turn", Some(&lead.id));
        let log_giant = crate::store::log_path(&w_giant.id, &t_giant).unwrap();
        let mut seq = 0;
        append(&log_giant, &w_giant.id, &t_giant, &mut seq, json!({"type": "user_message", "text": "Run big refactor"}));
        append(&log_giant, &w_giant.id, &t_giant, &mut seq, json!({"type": "turn_started"}));
        append(&log_giant, &w_giant.id, &t_giant, &mut seq, json!({"type": "assistant_text", "text": "```terminalx-report\n{\"status\":\"done\",\"result\":\"Big refactor complete.\",\"evidence\":[\"cargo test: exit 0\"]}\n```"}));
        for k in 0..650 {
            append(&log_giant, &w_giant.id, &t_giant, &mut seq, json!({"type": "status", "text": format!("step {k}")}));
        }
        append(&log_giant, &w_giant.id, &t_giant, &mut seq, json!({"type": "assistant_text", "text": "Closing note after report."}));
        append(&log_giant, &w_giant.id, &t_giant, &mut seq, json!({"type": "turn_completed", "status": "ok"}));
        assert_report_and_reply_eq(&w_giant.id, &t_giant, "giant-turn-fallback");

        // 3. Status-only noise (>650 events) after the last TurnCompleted: no TurnCompleted in tail.
        let (w_noise, t_noise) = make_tab("status-noise-tail", Some(&lead.id));
        let log_noise = crate::store::log_path(&w_noise.id, &t_noise).unwrap();
        let mut seq = 0;
        append(&log_noise, &w_noise.id, &t_noise, &mut seq, json!({"type": "user_message", "text": "Check status"}));
        append(&log_noise, &w_noise.id, &t_noise, &mut seq, json!({"type": "turn_started"}));
        append(&log_noise, &w_noise.id, &t_noise, &mut seq, json!({"type": "assistant_text", "text": "```terminalx-report\n{\"status\":\"partial\",\"result\":\"Halfway there.\",\"evidence\":[\"check: 1\"]}\n```"}));
        append(&log_noise, &w_noise.id, &t_noise, &mut seq, json!({"type": "turn_completed", "status": "ok"}));
        for k in 0..650 {
            append(&log_noise, &w_noise.id, &t_noise, &mut seq, json!({"type": "status", "text": format!("heartbeat {k}")}));
        }
        assert_report_and_reply_eq(&w_noise.id, &t_noise, "status-noise-fallback");

        // 4. Reminded worker whose missing report has >650 status events between reminder and completion:
        // must fall back so `reminded: true` is preserved identically.
        let (w_rem, t_rem) = make_tab("reminded-giant-turn", Some(&lead.id));
        let log_rem = crate::store::log_path(&w_rem.id, &t_rem).unwrap();
        let mut seq = 0;
        append(&log_rem, &w_rem.id, &t_rem, &mut seq, json!({"type": "user_message", "text": crate::worker_report::reminder(&crate::worker_report::NoReport::NoBlock)}));
        append(&log_rem, &w_rem.id, &t_rem, &mut seq, json!({"type": "turn_started"}));
        for k in 0..650 {
            append(&log_rem, &w_rem.id, &t_rem, &mut seq, json!({"type": "status", "text": format!("retry {k}")}));
        }
        append(&log_rem, &w_rem.id, &t_rem, &mut seq, json!({"type": "assistant_text", "text": "Still forgot the block."}));
        append(&log_rem, &w_rem.id, &t_rem, &mut seq, json!({"type": "turn_completed", "status": "ok"}));
        crate::worker_report::expect(&w_rem.id, &t_rem).unwrap();
        assert_report_and_reply_eq(&w_rem.id, &t_rem, "reminded-giant-turn-fallback");

        // 5. Empty worker (no log file yet).
        let (w_empty, t_empty) = make_tab("empty-worker", Some(&lead.id));
        assert_report_and_reply_eq(&w_empty.id, &t_empty, "empty-worker");

        // 6. Multi-worker `sessions.report --children-of` returns identical rows for all children.
        let batch = service.execute("sessions.report", json!({"childrenOf": lead.id}), "children").unwrap();
        let rows = batch["reports"].as_array().unwrap();
        assert_eq!(rows.len(), 5);
        for row in rows {
            let sid = row["sessionId"].as_str().unwrap();
            let tid = row["tabId"].as_str().unwrap();
            let mut expected = service.report_of(sid, tid, &service.manager.load_events(sid, tid).unwrap());
            expected["title"] = row["title"].clone();
            assert_eq!(row, &expected, "sessions_reports mismatch for {sid}");
        }
    }

    /// Only the end of a long log is read for it. The reason must be the one the whole log gives, also where that
    /// short read has no end of a turn in it.
    #[test]
    fn a_wait_says_why_a_turn_failed_however_long_its_log_is() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        let (service, _sink) = headless_service();
        const WHY: &str = "API Error: 400 The request was refused.";
        let turn = |n: usize, end: Value| vec![
            json!({"type": "user_message", "text": format!("Task {n}")}),
            json!({"type": "turn_started"}),
            json!({"type": "assistant_text", "text": format!("Answer {n}")}),
            end,
        ];
        let ok = || json!({"type": "turn_completed", "status": "ok"});
        let failed = || json!({"type": "turn_completed", "status": "error", "detail": WHY});
        let before = || (0..10).flat_map(|n| turn(n, ok())).collect::<Vec<_>>();
        // (what the log ends with, whether the short read has the end of the turn, what is said)
        let mut long_turn = turn(10, failed());
        drop(long_turn.splice(2..2, (0..650).map(|n| json!({"type": "status", "text": format!("step {n}")}))));
        let sent_since = [json!({"type": "user_message", "text": "Try again"}), json!({"type": "user_message", "text": "Are you there?"})];
        let cases = [
            ("the last of many turns", turn(10, failed()), true, Some(WHY)),
            ("a turn longer than the short read", long_turn, true, Some(WHY)),
            ("messages sent since, which it never took", [turn(10, failed()), sent_since.to_vec()].concat(), false, Some(WHY)),
            ("a turn that failed without a word", turn(10, json!({"type": "turn_completed", "status": "error"})), true, None),
        ];
        for (label, end, short_has_it, said) in cases {
            let session = crate::session_ops::create_session_entry(serde_json::from_value(json!({
                "projectPath": project.path, "useWorktree": false, "title": label, "tab": {"harness": "codex"},
            })).unwrap()).unwrap();
            let tab = session.tabs[0].id.clone();
            let log = crate::store::log_path(&session.id, &tab).unwrap();
            for (at, payload) in before().into_iter().chain(end).enumerate() {
                let seq = at + 1;
                let event = json!({"id": format!("e{seq}"), "sessionId": session.id, "tabId": tab, "harness": "codex", "seq": seq, "ts": "2026-11-10T10:00:00.000Z", "payload": payload});
                crate::store::append_line(&log, &event.to_string()).unwrap();
            }
            let (short, more) = service.manager.load_events_recent_turns(&session.id, &tab, 2).unwrap();
            let has_end = short.iter().any(|event| matches!(event.payload, crate::events::Payload::TurnCompleted { .. }));
            assert_eq!((more, has_end), (true, short_has_it), "{label}: the log is not what this case is about");

            let target = resolve_target(&session.id).unwrap();
            let mut answer = json!({});
            service.add_reply(&mut answer, WaitEnd::Recovery(RecoveryKind::Failed), &json!({"withReply": true}), &target, 1);
            // Never the answer of the turn before it, nor what this one said before it failed.
            assert_eq!(answer, said.map_or(json!({}), |why| json!({"reply": why})), "{label}");
            assert_eq!(said.map(str::to_owned), crate::worker_report::why_it_failed(&service.manager.load_events(&session.id, &tab).unwrap()), "{label}");
        }
    }

    #[test]
    fn control_worktree_resolution_matches_full_list_across_edge_cases() {
        use std::process::{Command, Stdio};

        fn git_quiet(cwd: &Path, args: &[&str]) {
            let status = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?}");
        }

        let _home = crate::store::temp_home();
        let (service, _sink) = headless_service();
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::paths::canonicalize(tmp.path()).unwrap();

        let repo = root.join("ctrl-repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_quiet(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("f.txt"), "a\n").unwrap();
        git_quiet(&repo, &["add", "f.txt"]);
        git_quiet(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);

        let linked = root.join("ctrl-wt-linked");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "feat", linked.to_str().unwrap()]);
        std::fs::write(linked.join("f.txt"), "a\nb\n").unwrap();

        let detached = root.join("ctrl-wt-detached");
        git_quiet(&repo, &["worktree", "add", "-q", "--detach", detached.to_str().unwrap()]);

        let mv_orig = root.join("ctrl-wt-old");
        let moved = root.join("ctrl-wt-moved");
        git_quiet(&repo, &["worktree", "add", "-q", "-b", "moved", mv_orig.to_str().unwrap()]);
        git_quiet(&repo, &["worktree", "move", mv_orig.to_str().unwrap(), moved.to_str().unwrap()]);

        let non_git = root.join("ctrl-plain");
        std::fs::create_dir_all(&non_git).unwrap();

        let project = projects::add(&repo.to_string_lossy()).unwrap();
        let plain = projects::add(&non_git.to_string_lossy()).unwrap();

        let linked_s = linked.to_string_lossy().into_owned();
        let detached_s = detached.to_string_lossy().into_owned();
        let moved_s = moved.to_string_lossy().into_owned();

        // Exact path, name, and substring resolution via sessions.list --worktree.
        assert_eq!(service.execute("sessions.list", json!({"project": project.path, "worktree": linked_s}), "r1").unwrap()["worktree"], linked_s);
        assert_eq!(service.execute("sessions.list", json!({"project": project.path, "worktree": "ctrl-wt-linked"}), "r2").unwrap()["worktree"], linked_s);
        assert_eq!(service.execute("sessions.list", json!({"project": project.path, "worktree": "wt-detached"}), "r3").unwrap()["worktree"], detached_s);
        assert_eq!(service.execute("sessions.list", json!({"project": project.path, "worktree": moved_s}), "r4").unwrap()["worktree"], moved_s);
        assert_eq!(service.execute("sessions.list", json!({"project": plain.path, "worktree": plain.path}), "r5").unwrap()["worktree"], plain.path);
        assert_eq!(service.execute("sessions.list", json!({"project": project.path, "worktree": root.join("missing").to_string_lossy()}), "r6").unwrap_err().code, "not_found");

        // Dry-run preview hydrates the exact same Workspace payload as workspaces::list().
        let full = crate::workspaces::list(Path::new(&project.path)).unwrap();
        for wt_path in [&linked_s, &detached_s, &moved_s] {
            let expected = serde_json::to_value(full.iter().find(|w| &w.path == wt_path).unwrap()).unwrap();
            let preview = service.execute("worktrees.delete", json!({"project": project.path, "worktree": wt_path, "dryRun": true}), "r7").unwrap();
            assert_eq!(preview["worktree"], expected, "dry-run preview workspace mismatch for {wt_path}");
        }
        // Main checkout is still refused by worktrees.delete.
        assert_eq!(service.execute("worktrees.delete", json!({"project": project.path, "worktree": project.path, "dryRun": true}), "r8").unwrap_err().code, "invalid_arguments");
    }
}

#[cfg(all(test, unix))]
#[path = "control_issue_tests.rs"]
mod issue_tests;

#[cfg(test)]
#[path = "control_jira_tests.rs"]
mod jira_tests;

#[cfg(test)]
#[path = "control_wait_tests.rs"]
mod wait_tests;

#[cfg(test)]
#[path = "control_bot_items_tests.rs"]
mod bot_items_tests;

#[cfg(test)]
#[path = "control_bot_orgs_tests.rs"]
mod bot_orgs_tests;

#[cfg(test)]
#[path = "control_bot_runs_tests.rs"]
mod bot_runs_tests;

#[cfg(test)]
#[path = "control_bot_cloud_tests.rs"]
mod bot_cloud_tests;

// Bots hand-offs from the command line (PRO-475).
#[path = "control_bot_handoffs.rs"]
mod bot_handoffs;

// A bot's suggestions from the command line (PRO-477).
#[path = "control_bot_suggestions.rs"]
mod bot_suggestions;
#[path = "control_bot_fixes.rs"]
mod bot_fixes;

// Bots' posts on GitHub and Linear from the command line (PRO-480).
#[path = "control_bot_channels.rs"]
mod bot_channels;
