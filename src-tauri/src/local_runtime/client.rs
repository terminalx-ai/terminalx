//! Native client for the local owner. Discovery is separate from calls: a
//! request never silently switches to a replacement process or retries a send.

use std::io::{BufRead, BufReader, Read, Write};

use crate::ipc::Stream as Socket;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::control::{ControlRequest, ControlResponse};

const MAX_RESPONSE: u64 = 32 * 1024 * 1024;
/// How long a call waits for the owner unless it says otherwise. Some calls
/// do real work: stopping an agent waits for its CLI to be gone.
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// How long a read the window shows, or a quick control, waits. Long enough
/// to outlast one terminal write that waits out [`crate::pty::INPUT_STALL`]
/// under a tab's lock; short enough that a wedged owner shows up as not
/// responding instead of as a window that hangs (#661).
pub const QUICK_TIMEOUT: Duration = Duration::from_secs(15);
/// Discovery and attachment: an owner that cannot answer these promptly is
/// not one a desktop can attach to, and a retry must not wait two minutes.
pub const LIFECYCLE_TIMEOUT: Duration = Duration::from_secs(10);
/// The desktop pings each stream this often, and the owner answers every ping.
const PING_INTERVAL: Duration = Duration::from_secs(5);
/// A hung owner never closes its socket. Silence this long, not even a pong,
/// is the only sign of it.
const LIVENESS_TIMEOUT: Duration = Duration::from_secs(15);

/// Retrying cannot help until something outside this desktop changes: an
/// owner from an incompatible build, or another desktop serving its windows.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct Blocked(pub String);

/// The owner took a request and did not answer it in time. It may still be
/// working on it, so the request's effect is unknown, not refused.
#[derive(Debug)]
pub struct Unresponsive {
    pub command: String,
    pub waited: Duration,
}

impl std::fmt::Display for Unresponsive {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "The TerminalX runtime did not answer {} within {} seconds.", self.command, self.waited.as_secs())
    }
}

impl std::error::Error for Unresponsive {}

/// The owner accepted a connection on its socket, then closed or broke it
/// without sending a response (for example when out of file descriptors or
/// failing mid-request). Repeated drops mean a live owner cannot serve.
#[derive(Debug)]
pub struct ConnectionDropped {
    pub command: String,
    pub detail: String,
}

impl std::fmt::Display for ConnectionDropped {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "The TerminalX runtime closed the connection without answering {} ({}).", self.command, self.detail)
    }
}

impl std::error::Error for ConnectionDropped {}

fn is_dropped_io(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::NotConnected
            | std::io::ErrorKind::UnexpectedEof
    )
}

/// The owner answered with a refusal. `busy` means it is already handling as
/// many requests as it will, all held up: to a caller, an owner that will not
/// answer, whatever the request.
#[derive(Debug)]
pub struct Refused {
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for Refused {}

/// Whether `error` says the owner holds its socket but will not answer: it
/// timed out, dropped the accepted connection without replying, or refused
/// for want of a free request place.
pub fn unanswered(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause.is::<Unresponsive>()
            || cause.is::<ConnectionDropped>()
            || cause.downcast_ref::<Refused>().is_some_and(|refused| refused.code == "busy")
    })
}

/// Whether `error` specifically says the owner accepted the connection and
/// then closed or broke it without answering. A single occurrence can happen
/// when a runtime exits cleanly mid-request; repeated occurrences mean a live
/// owner is stuck dropping connections.
pub fn dropped(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.is::<ConnectionDropped>())
}

/// What the owner says about itself without waiting on any of its work:
/// `runtime.liveness`, or `status` from an owner too old to have it.
fn liveness(socket: &Path, token: &str, timeout: Duration) -> Result<Value> {
    match request(socket, token, "runtime.liveness", json!({}), timeout) {
        Err(error) if error.downcast_ref::<Refused>().is_some_and(|refused| refused.code == "unsupported") => {
            request(socket, token, "status", json!({}), timeout)
        }
        answered => answered,
    }
}

/// What the owner says of its own build (#730).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Build {
    /// Its TerminalX version, the same as the app it was bundled with. `None`
    /// when it would not say.
    pub version: Option<semver::Version>,
    /// The phone features its owner operations serve: as it names them, or,
    /// from an owner too old to name them, as its release served them.
    pub mobile: serde_json::Map<String, Value>,
    /// The handover record it writes, which a desktop needs to replace it
    /// without stopping what it runs (#765). `None` from an owner that
    /// cannot be handed over: TerminalX 0.2.23 and before.
    pub handover: Option<u32>,
}

impl Build {
    /// From the owner's answer to `runtime.liveness`, or to `status` from an
    /// owner too old for that. `status` is asked of an owner whose answer
    /// leaves its version out: TerminalX 0.2.22 says it only there.
    fn read(answer: &Value, status: impl FnOnce() -> Result<Value>) -> Self {
        let local = &answer["localRuntime"];
        let said = |value: &Value| value.as_str().map(str::to_owned);
        let text = said(&local["version"]).or_else(|| said(&answer["appVersion"])).or_else(|| match status() {
            Ok(status) => said(&status["appVersion"]),
            Err(error) => {
                log::warn!("the local runtime did not say its version: {error:#}");
                None
            }
        });
        let version = text.and_then(|text| semver::Version::parse(&text)
            .inspect_err(|error| log::warn!("the local runtime's version {text:?} is not one this desktop reads: {error}")).ok());
        let mobile = local["mobileFeatures"].as_object().cloned()
            .or_else(|| super::mobile::released_features(version.as_ref()).as_object().cloned())
            .unwrap_or_default();
        let handover = local["handover"].as_u64().and_then(|format| u32::try_from(format).ok());
        Self { version, mobile, handover }
    }

    /// Whether this build is older than `app`. One that would not say its
    /// version is: every runtime since #730 says it without being asked.
    pub fn older_than(&self, app: &semver::Version) -> bool {
        self.version.as_ref().is_none_or(|version| version < app)
    }
}

pub struct Client {
    socket: PathBuf,
    /// The home's private `run` directory, where a guarded request's witness
    /// is made.
    run: PathBuf,
    token: zeroize::Zeroizing<String>,
    epoch: String,
    event_socket: PathBuf,
    /// The owner's `streamVersion`: 1 from one too old to say.
    streams: u64,
    build: Build,
    ping: Duration,
    liveness: Duration,
    local_vm: LocalVmCapability,
    /// Cached per-connection `runtime.session.accountSupport` capability so
    /// session/tab creation avoids an extra IPC round-trip on every request.
    account_support: std::sync::OnceLock<bool>,
}

/// The Local VM protocols the pinned owner serves: `localVm` in its liveness
/// answer, fixed for the owner's life. `None` where it serves none, or is
/// too old to say.
#[derive(Clone, Copy, Debug, Default)]
struct LocalVmCapability {
    protocol: Option<u64>,
    reconciliation: Option<u64>,
    onboarding: Option<u64>,
}

impl LocalVmCapability {
    fn of(pinned: &Value) -> Self {
        let local_vm = &pinned["localVm"];
        Self {
            protocol: local_vm["protocol"].as_u64(),
            reconciliation: local_vm["reconciliationProtocol"].as_u64(),
            onboarding: local_vm["onboardingProtocol"].as_u64(),
        }
    }
}

/// What one connection to the event socket carries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Stream {
    /// The app's events.
    Events,
    /// The output of the terminals one window shows.
    Terminals { window: String },
}

impl std::fmt::Display for Stream {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Events => write!(out, "the background runtime's event connection"),
            Self::Terminals { window } => write!(out, "terminal output of window {window:?}"),
        }
    }
}

fn io_transport_error(command: &str, waited: Duration, error: std::io::Error) -> anyhow::Error {
    if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) {
        return Unresponsive { command: command.into(), waited }.into();
    }
    if is_dropped_io(&error) {
        return ConnectionDropped { command: command.into(), detail: error.to_string() }.into();
    }
    error.into()
}

/// Bounds how long reads, and writes where `write` says, may wait on `socket`.
/// macOS refuses this with "Invalid argument" once the owner has closed the
/// connection. Nothing can wait on it then, so that is no failure here: the
/// write or read that follows gets what the owner still said, or finds that it
/// dropped the connection, as on systems that do not refuse.
/// The standard library refuses a bound of zero with the same kind of error,
/// but without one of the system: that is the caller's mistake and is returned.
fn bound_waits(socket: &Socket, read: Duration, write: Option<Duration>) -> std::io::Result<()> {
    let set = socket.set_read_timeout(Some(read)).and_then(|()| match write {
        Some(write) => socket.set_write_timeout(Some(write)),
        None => Ok(()),
    });
    match set {
        Err(error) if error.kind() == std::io::ErrorKind::InvalidInput && error.raw_os_error().is_some() => Ok(()),
        set => set,
    }
}

fn request(socket: &Path, token: &str, command: &str, params: Value, timeout: Duration) -> Result<Value> {
    let mut stream = crate::ipc::connect(socket).context("connect to the local runtime")?;
    let write_timeout = Duration::from_secs(5);
    bound_waits(&stream, timeout, Some(write_timeout))?;
    let request = ControlRequest { id: uuid::Uuid::new_v4().to_string(), token: token.into(), command: command.into(), params };
    let mut frame = serde_json::to_vec(&request)?;
    frame.push(b'\n');
    if let Err(error) = stream.write_all(&frame) {
        return Err(io_transport_error(command, write_timeout, error));
    }
    #[cfg(test)]
    if matches!(command, "runtime.session.workspace" | "runtime.session.pipeline") {
        let hook = AFTER_WORKSPACE_WRITE.lock().unwrap().take();
        if let Some(hook) = hook { hook(); }
    }
    let mut line = String::new();
    match BufReader::new(stream).take(MAX_RESPONSE + 1).read_line(&mut line) {
        Ok(0) => {
            return Err(ConnectionDropped { command: command.into(), detail: "closed without a response".into() }.into());
        }
        Ok(_) => {}
        Err(error) => {
            return Err(io_transport_error(command, timeout, error));
        }
    }
    if line.len() as u64 > MAX_RESPONSE { bail!("local runtime response exceeded its size limit"); }
    let response: ControlResponse = serde_json::from_str(&line).context("decode local runtime response")?;
    if response.id != request.id { bail!("local runtime response does not match its request"); }
    if !response.ok {
        let error = response.error.context("local runtime refused the request")?;
        return Err(Refused { code: error.code, message: error.message }.into());
    }
    Ok(response.result.unwrap_or(Value::Null))
}

impl Client {
    /// Read only the explicitly selected home, never an inherited CLI token
    /// that may address the installed app or a different worktree's runtime.
    pub fn connect(root: &Path) -> Result<Arc<Self>> {
        let root = crate::paths::canonicalize(root)?;
        let run = root.join("run");
        crate::private_fs::verify_dir(&run, "local runtime directory")?;
        let token = crate::private_fs::read_secret(&run.join("control.token"), 256, "local runtime credential file")?;
        let status = liveness(&crate::ipc::published(&root), &token, LIFECYCLE_TIMEOUT)?;
        let local = &status["localRuntime"];
        if status["runtimeKind"] != "local" || local["protocol"].as_u64() != Some(super::PROTOCOL) {
            return Err(Blocked("the running owner does not support this desktop's local runtime protocol; its work was left running".into()).into());
        }
        let socket = PathBuf::from(status["socket"].as_str().context("runtime has no control endpoint")?);
        let event_socket = PathBuf::from(local["eventSocket"].as_str().context("runtime has no event endpoint")?);
        if !crate::ipc::in_home(&root, &socket) || !crate::ipc::in_home(&root, &event_socket) {
            bail!("runtime endpoints are outside the selected home");
        }
        let epoch = local["epoch"].as_str().context("runtime has no epoch")?.to_string();
        let streams = local["streamVersion"].as_u64().unwrap_or(1);
        // Pin discovery to this owner. A publisher change between reading the
        // token and status cannot authorize commands to the replacement.
        let pinned = liveness(&socket, &token, LIFECYCLE_TIMEOUT)?;
        if pinned["localRuntime"]["epoch"] != epoch { bail!("runtime changed during attachment"); }
        let build = Build::read(&pinned, || request(&socket, &token, "status", json!({}), LIFECYCLE_TIMEOUT));
        let client = Arc::new(Self { socket, run, event_socket, token, epoch, streams, build, ping: PING_INTERVAL, liveness: LIVENESS_TIMEOUT,
            local_vm: LocalVmCapability::of(&pinned), account_support: std::sync::OnceLock::new() });
        // Older owners can still serve local work. No receipt means no
        // forwarded network authority; never synthesize it from a boolean.
        if let Err(error) = client.refresh_data_privacy_within(LIFECYCLE_TIMEOUT) {
            crate::data_privacy::install_forwarding(None);
            log::warn!("local runtime privacy authority unavailable: {error:#}");
        }
        Ok(client)
    }

    /// A client of the event socket at `event_socket` alone, as discovery
    /// would have found it: for tests that serve a stream in process.
    #[cfg(test)]
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) fn for_stream(event_socket: PathBuf, token: &str, epoch: &str) -> Arc<Self> {
        Arc::new(Self { socket: event_socket.with_file_name("unused.sock"), run: std::env::temp_dir(), event_socket, token: token.to_string().into(),
            epoch: epoch.into(), streams: super::STREAM_VERSION, build: Build::default(), ping: PING_INTERVAL, liveness: LIVENESS_TIMEOUT,
            local_vm: LocalVmCapability::default(), account_support: std::sync::OnceLock::new() })
    }

    /// The same owner, pinged every `ping` and given up on after `liveness`
    /// of silence: a test hangs an owner without waiting the full deadline.
    pub fn with_liveness(&self, ping: Duration, liveness: Duration) -> Arc<Self> {
        let account_support = std::sync::OnceLock::new();
        if let Some(&val) = self.account_support.get() {
            let _ = account_support.set(val);
        }
        Arc::new(Self { socket: self.socket.clone(), run: self.run.clone(), token: self.token.clone(), epoch: self.epoch.clone(),
            event_socket: self.event_socket.clone(), streams: self.streams, build: self.build.clone(), ping, liveness, local_vm: self.local_vm, account_support })
    }

    pub(crate) fn cached_account_support(&self, probe: impl FnOnce() -> Result<bool>) -> Result<bool> {
        if let Some(&supported) = self.account_support.get() {
            return Ok(supported);
        }
        let supported = probe()?;
        let _ = self.account_support.set(supported);
        Ok(supported)
    }

    pub(crate) fn ping_interval(&self) -> Duration { self.ping }

    pub(crate) fn refresh_data_privacy(&self) -> Result<crate::data_privacy::Status> {
        self.refresh_data_privacy_within(CALL_TIMEOUT)
    }

    fn refresh_data_privacy_within(&self, timeout: Duration) -> Result<crate::data_privacy::Status> {
        let applied: crate::data_privacy::OwnerStatus = self.call_within("runtime.dataPrivacy.refresh", json!({}), timeout)?;
        let authority = applied.network_authority.filter(|authority| authority.runtime == self.epoch);
        crate::data_privacy::install_forwarding(authority);
        Ok(applied.status)
    }

    pub(crate) fn workspace<T: DeserializeOwned>(&self, operation: &str, params: Value, origin: crate::data_privacy::Ticket) -> Result<T> {
        self.workspace_within(operation, params, origin, CALL_TIMEOUT)
    }

    pub(crate) fn workspace_within<T: DeserializeOwned>(&self, operation: &str, params: Value, origin: crate::data_privacy::Ticket, timeout: Duration) -> Result<T> {
        self.network_call_within("runtime.session.workspace", operation, params, origin, timeout)
    }

    pub(crate) fn network_call<T: DeserializeOwned>(&self, command: &str, operation: &str, params: Value, origin: crate::data_privacy::Ticket) -> Result<T> {
        self.network_call_within(command, operation, params, origin, CALL_TIMEOUT)
    }

    fn network_call_within<T: DeserializeOwned>(&self, command: &str, operation: &str, params: Value, origin: crate::data_privacy::Ticket, timeout: Duration) -> Result<T> {
        let authority = origin.forwarded(&self.epoch);
        let params = json!({"operation":operation,"params":params,"networkAuthority":authority,"networkAllowed":authority.is_some()});
        // The immutable owner-issued generation travels all the way through
        // serialization, unread backlog and handover. Neither endpoint may
        // upgrade it, including if policy changes after this last local check.
        #[cfg(test)]
        {
            let pause = BEFORE_WORKSPACE_SEND.lock().unwrap().take();
            if let Some(pause) = pause { pause(); }
        }
        self.call_within(command, params, timeout)
    }

    pub fn call<T: DeserializeOwned>(&self, command: &str, params: Value) -> Result<T> {
        self.call_within(command, params, CALL_TIMEOUT)
    }

    /// A call that gives up with [`Unresponsive`] after `timeout`.
    pub fn call_within<T: DeserializeOwned>(&self, command: &str, params: Value, timeout: Duration) -> Result<T> {
        self.call_witnessed(command, params, timeout, true)
    }

    /// [`Self::call_within`] with no witness, for a request the runtime
    /// judges without one: the window's registration to a runtime that takes
    /// none, or from a window that cannot read its key (`desktop`).
    pub(crate) fn call_unwitnessed<T: DeserializeOwned>(&self, command: &str, params: Value, timeout: Duration) -> Result<T> {
        self.call_witnessed(command, params, timeout, false)
    }

    fn call_witnessed<T: DeserializeOwned>(&self, command: &str, mut params: Value, timeout: Duration, witnessed: bool) -> Result<T> {
        if matches!(command, "runtime.session.create" | "runtime.session.rowStatuses" | "runtime.session.workspaceSetup" | "runtime.pty.githubLogin") {
            params["networkAuthority"] = serde_json::to_value(crate::github_process::ticket().forwarded(&self.epoch))?;
        }
        // Making a pairing code, letting a computer in and registering as the
        // window say who asks (`serve_cli::consent`): the runtime refuses its own agents.
        let witness = if witnessed { crate::serve_cli::consent::witness_for(command, &self.run, &mut params)? } else { None };
        let answer = match request(&self.socket, &self.token, command, params.clone(), timeout) {
            // A runtime from before the guard takes no `consent` and refuses
            // the field; it has no guard to satisfy.
            Err(error) if witness.is_some() && error.downcast_ref::<Refused>().is_some_and(|refused| refused.code == "invalid_arguments") => {
                drop(witness);
                if let Some(object) = params.as_object_mut() { object.remove(crate::serve_cli::consent::PARAM); }
                request(&self.socket, &self.token, command, params, timeout)
            }
            answered => answered,
        };
        serde_json::from_value(answer?).context("decode local runtime result")
    }

    pub(crate) fn require_local_vm(&self) -> Result<()> {
        if self.local_vm.protocol != Some(crate::local_vm::journal::PROTOCOL as u64) {
            bail!("This running local owner does not support Local VM tasks. Its existing work remains running; no operation was sent. Update/reconnect deliberately after resolving that work.");
        }
        Ok(())
    }

    /// A read the window shows or a quick control: see [`QUICK_TIMEOUT`].
    pub fn quick<T: DeserializeOwned>(&self, command: &str, params: Value) -> Result<T> {
        self.call_within(command, params, QUICK_TIMEOUT)
    }

    pub fn epoch(&self) -> &str { &self.epoch }

    /// The owner's build, as it said when this client attached.
    pub fn build(&self) -> &Build { &self.build }

    /// The owner's full `status`, which every runtime answers: what it runs
    /// (`runningTabs`) and its version. It may wait on the owner's sessions.
    pub fn status(&self) -> Result<Value> { self.quick("status", json!({})) }

    /// See [`liveness`]: answered while the owner's sessions are held up, so
    /// asking never takes a request place that stays taken.
    pub fn liveness(&self, timeout: Duration) -> Result<Value> { liveness(&self.socket, &self.token, timeout) }

    /// Stop the owner and all it runs, to start another in its place: what was at work goes on there.
    pub fn stop_all(&self) -> Result<()> {
        let _: Value = self.call_within("runtime.stopAll", json!({"epoch":self.epoch}), CALL_TIMEOUT)?;
        Ok(())
    }

    /// [`Self::stop_all`] because a person asked for it: nothing goes on by
    /// itself afterwards. An older owner does not read why, and stops all the same.
    pub fn stop_all_for_person(&self, timeout: Duration) -> Result<()> {
        let _: Value = self.call_within("runtime.stopAll", json!({"epoch":self.epoch,"byPerson":true}), timeout)?;
        Ok(())
    }

    pub(crate) fn require_vm_reconciliation(&self) -> Result<()> {
        if self.local_vm.reconciliation != Some(crate::local_vm::provisioning::PROTOCOL) {
            bail!("This running local owner does not support verified provisioning reconciliation and deletion. Its existing work remains running; no operation was sent. Update/reconnect deliberately; no owner restart or fallback was attempted.");
        }
        Ok(())
    }
    pub(crate) fn require_vm_onboarding(&self) -> Result<()> {
        if self.local_vm.onboarding != Some(crate::local_vm::setup::PROTOCOL) {
            bail!("This pinned owner does not support guided VM setup. Existing work was left running; no setup/installer was sent. Update the owner deliberately after inspecting retained work.");
        }
        Ok(())
    }

    /// Whether the owner takes a connection for one stream, and says when a
    /// view or events fall behind instead of closing it (#716).
    pub fn names_streams(&self) -> bool { self.streams >= 2 }

    /// A connection that carries `stream`. An owner too old to take one
    /// stream at a time sends both, and the bridge drops what it was not after.
    pub fn stream(&self, stream: &Stream) -> Result<Connection> {
        let handshake = Duration::from_secs(10);
        let write_timeout = Duration::from_secs(5);
        let mut socket = crate::ipc::connect(&self.event_socket).map_err(|error| {
            // Control discovery just succeeded for this owner; classify peer
            // refuse/drop/timeout as unhealthy runtime, while leaving local
            // client errors (e.g. PermissionDenied or client-side EMFILE) as
            // ordinary connect failures so auto-recovery won't kill a healthy server.
            if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) {
                return anyhow::Error::new(Unresponsive { command: "runtime.stream".into(), waited: handshake });
            }
            if is_dropped_io(&error) || error.kind() == std::io::ErrorKind::ConnectionRefused {
                return anyhow::Error::new(ConnectionDropped { command: "runtime.stream".into(), detail: error.to_string() });
            }
            anyhow::Error::new(error).context("connect to the local runtime event socket")
        })?;
        bound_waits(&socket, handshake, Some(write_timeout))?;
        let mut frame = serde_json::to_vec(&hello(self.token.as_str(), self.names_streams().then_some(stream)))?;
        frame.push(b'\n');
        if let Err(error) = socket.write_all(&frame) {
            return Err(io_transport_error("runtime.stream", write_timeout, error));
        }
        let mut read = BufReader::new(socket.try_clone()?);
        let hello = receive_handshake(&mut read, handshake)?;
        if hello["type"] != "ready" || hello["attachment"]["epoch"] != self.epoch {
            bail!("runtime changed before event attachment");
        }
        let attachment: AttachmentIdentity = serde_json::from_value(hello["attachment"].clone())?;
        if attachment.lease.is_empty() || attachment.lease.len() > 128 { bail!("invalid runtime attachment lease"); }
        // The bridge pings every `ping` interval, so a live owner always has
        // something to say well within this deadline.
        bound_waits(read.get_ref(), self.liveness, None)?;
        Ok(Connection { read, write: socket, attachment, silence: self.liveness })
    }
}

/// The first frame on the event socket. `stream` is left out for an owner
/// that does not know it, which refuses a hello with fields it does not know.
fn hello(token: &str, stream: Option<&Stream>) -> Value {
    let mut hello = json!({"protocol":super::PROTOCOL, "token":token});
    match stream {
        Some(Stream::Events) => { hello["stream"] = json!("events"); }
        Some(Stream::Terminals { window }) => {
            hello["stream"] = json!("terminals");
            hello["window"] = json!(window);
        }
        None => {}
    }
    hello
}

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentIdentity {
    pub epoch: String,
    pub lease: String,
}

pub struct Connection {
    attachment: AttachmentIdentity,
    read: BufReader<Socket>,
    write: Socket,
    /// How long the owner may say nothing before it is taken for hung.
    silence: Duration,
}

impl Connection {
    pub fn attachment(&self) -> &AttachmentIdentity { &self.attachment }

    pub fn writer(&self) -> Result<Socket> { Ok(self.write.try_clone()?) }

    pub fn receive(&mut self) -> Result<Value> { receive(&mut self.read, self.silence) }
}

/// First frame on a fresh event socket: classifies timeouts and immediate
/// drops as [`Unresponsive`] / [`ConnectionDropped`] so attachment health and
/// automatic recovery see a wedged or dead event listener.
fn receive_handshake(read: &mut BufReader<Socket>, silence: Duration) -> Result<Value> {
    let mut line = String::new();
    match read.take(1024 * 1024 + 1).read_line(&mut line) {
        Ok(0) => Err(ConnectionDropped { command: "runtime.stream".into(), detail: "closed without a ready frame".into() }.into()),
        Ok(count) if count > 1024 * 1024 => bail!("local event frame exceeded its size limit"),
        Ok(_) => Ok(serde_json::from_str(&line)?),
        Err(error) => {
            if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) || is_dropped_io(&error) {
                Err(io_transport_error("runtime.stream", silence, error))
            } else {
                Err(anyhow::Error::new(error).context("reading from the background runtime failed"))
            }
        }
    }
}

/// One frame. Its errors say what happened, for the log of a lost connection.
fn receive(read: &mut BufReader<Socket>, silence: Duration) -> Result<Value> {
    let mut line = String::new();
    let count = match read.take(1024 * 1024 + 1).read_line(&mut line) {
        Ok(count) => count,
        Err(error) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) =>
            bail!("the background runtime sent nothing, not even a pong, for {}", super::log_file::span(silence)),
        Err(error) => return Err(anyhow::Error::new(error).context("reading from the background runtime failed")),
    };
    if count == 0 { bail!("the background runtime closed the connection"); }
    if count > 1024 * 1024 { bail!("local event frame exceeded its size limit"); }
    Ok(serde_json::from_str(&line)?)
}

#[cfg(test)]
mod local_vm_tests {
    use super::*;
    #[test]
    fn older_owner_cannot_receive_guided_create_setup_or_actions() {
        for capability in [None,Some(0),Some(u64::MAX)] {
            let client=Arc::new(Client {run:PathBuf::new(),socket:PathBuf::from("/nonexistent-pro114-onboarding-owner.sock"),event_socket:PathBuf::new(),token:zeroize::Zeroizing::new("test-only".into()),epoch:"old-owner".into(),ping:PING_INTERVAL,liveness:LIVENESS_TIMEOUT,streams:super::super::STREAM_VERSION,build:Build::default(),local_vm:LocalVmCapability{protocol:Some(crate::local_vm::journal::PROTOCOL as u64),reconciliation:Some(crate::local_vm::provisioning::PROTOCOL),onboarding:capability},account_support:std::sync::OnceLock::new()});
            let sessions=super::super::sessions::Sessions::new(client);
            for method in ["environment.create","environment.setup","environment.setupReadiness","environment.setupAction","environment.setupAuth"] {
                let error=sessions.local_vm(method,json!({"confirm":true})).unwrap_err().to_string();
                assert!(error.contains("no setup/installer was sent"),"{error}");
                assert!(!error.contains("connect to the local runtime"));
            }
        }
    }
    #[test]
    fn old_or_mismatched_owner_capability_is_refused_before_any_socket_send() {
        for protocol in [None,Some(0),Some(u64::MAX)] {
            let client=Arc::new(Client {run:PathBuf::new(),socket:PathBuf::from("/nonexistent-pro114-test-owner.sock"),event_socket:PathBuf::new(),token:zeroize::Zeroizing::new("test-only".into()),epoch:"old-owner".into(),ping:PING_INTERVAL,liveness:LIVENESS_TIMEOUT,streams:super::super::STREAM_VERSION,build:Build::default(),local_vm:LocalVmCapability{protocol,reconciliation:None,onboarding:None},account_support:std::sync::OnceLock::new()});
            let error=super::super::sessions::Sessions::new(client).local_vm("configure",json!({"enabled":true})).unwrap_err().to_string();
            assert!(error.contains("no operation was sent"),"{error}");
            assert!(!error.contains("connect to the local runtime"));
        }
    }
    #[test]
    fn existing_vm_owner_without_reconciliation_cannot_receive_preview_confirm_or_delete() {
        for capability in [None,Some(0),Some(u64::MAX)] {
            let client=Arc::new(Client {run:PathBuf::new(),socket:PathBuf::from("/nonexistent-pro114-test-owner.sock"),event_socket:PathBuf::new(),token:zeroize::Zeroizing::new("test-only".into()),epoch:"old-owner".into(),ping:PING_INTERVAL,liveness:LIVENESS_TIMEOUT,streams:super::super::STREAM_VERSION,build:Build::default(),local_vm:LocalVmCapability{protocol:Some(crate::local_vm::journal::PROTOCOL as u64),reconciliation:capability,onboarding:None},account_support:std::sync::OnceLock::new()});
            let sessions=super::super::sessions::Sessions::new(client);
            for (method,params) in [("environment.inspect",json!({"purpose":"provisionRecovery"})),("environment.inspect",json!({"purpose":"deletion"})),("environment.reconcileProvision",json!({"confirm":true})),("environment.delete",json!({"confirm":true}))] {
                let error=sessions.local_vm(method,params).unwrap_err().to_string();
                assert!(error.contains("no operation was sent"),"{error}");
                assert!(!error.contains("connect to the local runtime"));
            }
        }
    }
}

#[cfg(test)]
pub(crate) static BEFORE_WORKSPACE_SEND: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>> = std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) static AFTER_WORKSPACE_WRITE: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>> = std::sync::Mutex::new(None);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::control::ControlError;
    use crate::ipc::Listener as UnixListener;
    use std::sync::{Arc, Mutex};

    /// An owner that answers each request as `answer` says, or holds it
    /// unanswered (`None`). Returns its socket and the commands it was sent.
    fn owner(dir: &Path, answer: fn(&ControlRequest) -> Option<ControlResponse>) -> (PathBuf, Arc<Mutex<Vec<String>>>) {
        let socket = crate::ipc::test_endpoint(dir, "owner.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = asked.clone();
        std::thread::spawn(move || for stream in listener.incoming().flatten() {
            let seen = seen.clone();
            std::thread::spawn(move || {
                let mut line = String::new();
                BufReader::new(stream.try_clone().unwrap()).read_line(&mut line).unwrap();
                let request: ControlRequest = serde_json::from_str(&line).unwrap();
                seen.lock().unwrap().push(request.command.clone());
                match answer(&request) {
                    Some(response) => { let _ = writeln!(&stream, "{}", serde_json::to_string(&response).unwrap()); }
                    None => std::thread::sleep(Duration::from_secs(10)),
                }
            });
        });
        (socket, asked)
    }

    fn refusal(request: &ControlRequest, code: &str) -> Option<ControlResponse> {
        Some(ControlResponse::failure(request.id.clone(), ControlError::new(code, "refused", None::<String>)))
    }

    #[test]
    fn a_hello_names_its_stream_only_to_an_owner_that_knows_them() {
        let main = Stream::Terminals { window: "main".into() };
        assert_eq!(hello("t", Some(&main)), json!({"protocol": super::super::PROTOCOL, "token": "t", "stream": "terminals", "window": "main"}));
        assert_eq!(hello("t", Some(&Stream::Events)), json!({"protocol": super::super::PROTOCOL, "token": "t", "stream": "events"}));
        assert_eq!(hello("t", None), json!({"protocol": super::super::PROTOCOL, "token": "t"}), "what an owner from before #716 accepts");
    }

    #[test]
    fn an_owner_too_old_for_liveness_is_asked_for_its_status() {
        let dir = tempfile::tempdir().unwrap();
        let (socket, asked) = owner(dir.path(), |request| match request.command.as_str() {
            "runtime.liveness" => refusal(request, "unsupported"),
            _ => Some(ControlResponse::success(request.id.clone(), json!({"localRuntime": {"epoch": "old"}}))),
        });
        assert_eq!(liveness(&socket, "token", QUICK_TIMEOUT).unwrap()["localRuntime"]["epoch"], "old");
        assert_eq!(*asked.lock().unwrap(), ["runtime.liveness", "status"]);
    }

    #[test]
    fn an_owner_that_answers_liveness_is_never_asked_for_status() {
        let dir = tempfile::tempdir().unwrap();
        let (socket, asked) = owner(dir.path(), |request| Some(ControlResponse::success(request.id.clone(), json!({"command": request.command}))));
        assert_eq!(liveness(&socket, "token", QUICK_TIMEOUT).unwrap()["command"], "runtime.liveness");
        assert_eq!(*asked.lock().unwrap(), ["runtime.liveness"]);
    }

    /// macOS refuses to bound the waits on a connection its owner has closed.
    /// That says nothing about whether the owner answered: what it said before
    /// it closed is still there to read.
    #[cfg(unix)]
    #[test]
    fn a_connection_its_owner_closed_still_gives_up_what_was_said() {
        let dir = tempfile::tempdir().unwrap();
        let path = crate::ipc::test_endpoint(dir.path(), "owner.sock");
        let listener = UnixListener::bind(&path).unwrap();
        for said in ["", "an answer\n"] {
            let socket = crate::ipc::connect(&path).unwrap();
            let owner = listener.incoming().next().unwrap().unwrap();
            assert!(bound_waits(&socket, Duration::ZERO, None).is_err(), "a mistake of ours is still one");
            (&owner).write_all(said.as_bytes()).unwrap();
            drop(owner);
            bound_waits(&socket, QUICK_TIMEOUT, None).unwrap();
            bound_waits(&socket, QUICK_TIMEOUT, Some(QUICK_TIMEOUT)).unwrap();
            let mut heard = String::new();
            BufReader::new(socket).read_to_string(&mut heard).unwrap();
            assert_eq!(heard, said);
        }
    }

    /// An owner that attaches the desktop, sends an event and closes at once
    /// did answer: the desktop gets the event, and only then the drop.
    #[cfg(unix)]
    #[test]
    fn a_stream_closed_right_after_its_first_event_still_delivers_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = crate::ipc::test_endpoint(dir.path(), "events.sock");
        let listener = UnixListener::bind(&path).unwrap();
        std::thread::spawn(move || for stream in listener.incoming().flatten() {
            let mut hello = String::new();
            BufReader::new(&stream).read_line(&mut hello).unwrap();
            let ready = json!({"type": "ready", "attachment": {"epoch": "e", "lease": "l"}});
            (&stream).write_all(format!("{ready}\n{}\n", json!({"type": "event"})).as_bytes()).unwrap();
        });
        let client = Client::for_stream(path, "token", "e");
        for _ in 0..200 {
            let mut connection = client.stream(&Stream::Events).unwrap();
            assert_eq!(connection.receive().unwrap()["type"], "event");
            assert!(connection.receive().is_err(), "and then it is gone");
        }
    }

    /// The review of #661: with every request place held by stuck work, an
    /// owner answers `busy`, and a desktop must offer a restart for that just
    /// as for an owner that never answers.
    #[test]
    fn an_owner_that_turns_requests_away_or_never_answers_is_not_answering() {
        let dir = tempfile::tempdir().unwrap();
        let (busy, _) = owner(&subdir(dir.path(), "busy"), |request| refusal(request, "busy"));
        let error = request(&busy, "token", "runtime.liveness", json!({}), QUICK_TIMEOUT).unwrap_err();
        assert!(unanswered(&error), "{error:#}");
        assert_eq!(error.to_string(), "busy: refused", "a refusal still reads as it did");

        let (silent, _) = owner(&subdir(dir.path(), "silent"), |_| None);
        let error = request(&silent, "token", "runtime.liveness", json!({}), Duration::from_millis(200)).unwrap_err();
        assert!(error.is::<Unresponsive>() && unanswered(&error), "{error:#}");

        let (unauthorized, _) = owner(&subdir(dir.path(), "refuses"), |request| refusal(request, "unauthorized"));
        let error = request(&unauthorized, "token", "runtime.liveness", json!({}), QUICK_TIMEOUT).unwrap_err();
        assert!(!unanswered(&error), "an owner that answers with a reason is answering: {error:#}");

        // An owner that accepts connections and immediately closes them without
        // answering (e.g. out of file descriptors) must be classified as
        // unanswered rather than surfacing a raw JSON EOF parse error.
        let dropping = crate::ipc::test_endpoint(&subdir(dir.path(), "drops"), "owner.sock");
        let listener = UnixListener::bind(&dropping).unwrap();
        std::thread::spawn(move || for stream in listener.incoming().flatten() {
            drop(stream);
        });
        let error = request(&dropping, "token", "runtime.liveness", json!({}), QUICK_TIMEOUT).unwrap_err();
        assert!(error.is::<ConnectionDropped>() && dropped(&error) && unanswered(&error), "an owner that drops connections unanswered must be flagged: {error:#}");
        assert!(!format!("{error:#}").contains("EOF while parsing a value"), "should report a dropped connection, not raw JSON EOF: {error:#}");

        // An owner that reads the request and then closes without replying (0-byte EOF)
        // must also be classified as ConnectionDropped, never raw JSON EOF.
        let eof_owner = crate::ipc::test_endpoint(&subdir(dir.path(), "eof"), "owner.sock");
        let eof_listener = UnixListener::bind(&eof_owner).unwrap();
        std::thread::spawn(move || for stream in eof_listener.incoming().flatten() {
            let mut line = String::new();
            let _ = BufReader::new(&stream).read_line(&mut line);
            drop(stream);
        });
        let error = request(&eof_owner, "token", "runtime.liveness", json!({}), QUICK_TIMEOUT).unwrap_err();
        assert!(error.is::<ConnectionDropped>() && dropped(&error) && unanswered(&error), "EOF without reply must be ConnectionDropped: {error:#}");
        assert!(!format!("{error:#}").contains("EOF while parsing a value"), "{error:#}");
    }

    /// #730: what a desktop learns of each runtime still in use, from the
    /// answer it attached with, and from `status` only when that leaves out
    /// the version.
    #[test]
    fn each_runtimes_build_is_read_from_what_it_says() {
        let app = semver::Version::parse(env!("CARGO_PKG_VERSION")).unwrap();
        let unasked = || -> Result<Value> { panic!("an owner that said its version is not asked again") };
        let five = super::super::mobile::released_features(Some(&semver::Version::new(0, 2, 22)));

        // This build: it names both itself.
        let current = super::super::Lifetime::new(super::super::IDLE_GRACE).status();
        let build = Build::read(&json!({"localRuntime": current}), unasked);
        assert_eq!(build.version.as_ref(), Some(&app));
        assert_eq!(Value::Object(build.mobile.clone()), super::super::mobile::features());
        assert!(!build.older_than(&app));
        let named = Build::read(&json!({"localRuntime": {"version": "9.0.0", "mobileFeatures": {"terminal": 2}}}), unasked);
        assert_eq!(Value::Object(named.mobile), json!({"terminal": 2}), "a runtime's own list, not its release's");

        // 0.2.22 answers liveness without its version, which `status` has.
        let asked = std::cell::Cell::new(false);
        let build = Build::read(&json!({"localRuntime": {"epoch": "e"}}), || { asked.set(true); Ok(json!({"appVersion": "0.2.22"})) });
        assert!(asked.get());
        assert_eq!(build.version, Some(semver::Version::new(0, 2, 22)));
        assert_eq!(Value::Object(build.mobile), five);

        // 0.2.21 has no liveness: its `status` was the answer.
        let build = Build::read(&json!({"appVersion": "0.2.21", "localRuntime": {"epoch": "e"}}), unasked);
        assert_eq!(build.version, Some(semver::Version::new(0, 2, 21)));
        assert!(build.mobile.is_empty(), "no terminal, session controls, new sessions, Mac settings or send ids");
        assert!(build.older_than(&semver::Version::new(0, 2, 22)));

        // One that will not say is taken for older, and offered nothing.
        let build = Build::read(&json!({"localRuntime": {}}), || anyhow::bail!("timed out"));
        assert_eq!(build.version, None);
        assert!(build.mobile.is_empty() && build.older_than(&semver::Version::new(0, 0, 1)));
        let build = Build::read(&json!({"appVersion": "not a version"}), unasked);
        assert!(build.version.is_none() && build.mobile.is_empty());
    }

    fn subdir(parent: &Path, name: &str) -> PathBuf {
        let dir = parent.join(name);
        std::fs::create_dir(&dir).unwrap();
        dir
    }
}
